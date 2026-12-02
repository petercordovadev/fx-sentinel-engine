/**
 * @fileoverview Almacén de archivos con escritura atómica (`temp + fsync + rename`).
 *
 * NOTA PEDAGÓGICA DE ARQUITECTURA:
 * Llamar directamente a `fs.writeFile('ledger.json', data)` en producción es un riesgo
 * grave de corrupción de datos: si el proceso recibe `SIGKILL`, se queda sin disco o
 * ocurre un corte eléctrico a mitad de escritura, el archivo queda truncado/corrupto.
 *
 * El patrón **Write-Then-Rename** aprovecha la atomicidad de `rename(2)` en POSIX:
 * 1. Escribimos los bytes completos en un archivo temporal dentro del mismo directorio.
 * 2. Ejecutamos `fileHandle.sync()` (`fsync`) para forzar el volcado a disco físico.
 * 3. Reemplazamos el archivo destino con `rename()`, operación atómica a nivel de inodo:
 *    cualquier lector ve o la versión anterior íntegra o la nueva íntegra, nunca basura.
 */

import { mkdir, open, readFile, rename, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * Escritor/lector JSON atómico con serialización secuencial para evitar carreras en disco.
 */
export class AtomicFileStore {
  /** @readonly @type {string} */
  filePath;

  /** @type {Promise<void>} */
  #writeChain = Promise.resolve();

  /**
   * @param {string} filePath
   */
  constructor(filePath) {
    this.filePath = filePath;
  }

  /**
   * Lee y parsea el contenido JSON del archivo, o devuelve `defaultValue` si aún no existe.
   *
   * @template T
   * @param {T} defaultValue
   * @returns {Promise<T>}
   */
  async read(defaultValue) {
    try {
      const raw = await readFile(this.filePath, 'utf8');
      return /** @type {T} */ (JSON.parse(raw));
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'ENOENT'
      ) {
        return defaultValue;
      }
      throw error;
    }
  }

  /**
   * Persiste `data` de forma atómica (`write` -> `fsync` -> `rename`), encolando escrituras
   * concurrentes para evitar sobrescrituras entre llamadas paralelas.
   *
   * @param {unknown} data
   * @returns {Promise<void>}
   */
  write(data) {
    const task = this.#writeChain.then(() => this.#writeAtomic(data));
    // Mantenemos la cadena viva aunque una escritura puntual falle
    this.#writeChain = task.catch(() => {});
    return task;
  }

  /**
   * @param {unknown} data
   * @returns {Promise<void>}
   */
  async #writeAtomic(data) {
    const dir = dirname(this.filePath);
    await mkdir(dir, { recursive: true });

    const tmpPath = join(dir, `.tmp-${process.pid}-${randomUUID()}.json`);
    const payload = JSON.stringify(data, null, 2);

    /** @type {import('node:fs/promises').FileHandle | null} */
    let handle = null;
    try {
      handle = await open(tmpPath, 'w', 0o600);
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
      await handle.close();
      handle = null;

      await rename(tmpPath, this.filePath);
    } catch (error) {
      if (handle) {
        await handle.close().catch(() => {});
      }
      await unlink(tmpPath).catch(() => {});
      throw error;
    }
  }
}
