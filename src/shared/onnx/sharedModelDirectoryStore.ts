/**
 * @file src/shared/onnx/sharedModelDirectoryStore.ts
 * 文件职责：管理跨浏览器共享模型目录的公共类型契约、IndexedDB 授权句柄持久化与刚写入校验收据缓存。
 * 主要内容：定义共享命名空间、权限状态与清单统计接口；实现带超时的 IndexedDB 打开与读写、防并发旧读覆盖的代次缓存、系统目录选择与断开授权以及收据 LRU 维护。
 * 模块边界：仅依赖浏览器 IndexedDB 与 showDirectoryPicker API，不执行模型文件流式校验、哈希计算或分区目录扫描；由同目录完整性模块和入口模块复用。
 */

export type SharedModelNamespace = 'whisper' | 'translation' | 'tts' | 'ocr';
export const SHARED_MODEL_NAMESPACES: readonly SharedModelNamespace[] = ['whisper', 'translation', 'tts', 'ocr'] as const;

export type SharedModelPermissionState = 'granted' | 'prompt' | 'denied' | 'unavailable';
export type PermissionMode = 'read' | 'readwrite';

type DirectoryPickerWindow = Window & {
  showDirectoryPicker?: (options?: {mode?: 'read' | 'readwrite'}) => Promise<FileSystemDirectoryHandle>;
};

export interface SharedModelDirectoryStatus {
  supported: boolean;
  configured: boolean;
  read: SharedModelPermissionState;
  write: SharedModelPermissionState;
}

export interface SharedModelEntryIdentity {
  namespace: SharedModelNamespace;
  modelId: string;
  revision: string;
  file: string;
  folder: string;
  maxBytes?: number;
}

export interface SharedModelEntryMetadata {
  schema: 1;
  namespace?: SharedModelNamespace;
  modelId: string;
  revision: string;
  file: string;
  bytes: number;
  sha256: string;
  lastModified?: number;
}

export interface SharedModelNamespaceSummary {
  namespace: SharedModelNamespace;
  files: number;
  bytes: number;
  models: string[];
}

export interface SharedModelDirectoryInventory {
  totalFiles: number;
  totalBytes: number;
  namespaces: Record<SharedModelNamespace, SharedModelNamespaceSummary>;
}

export interface SharedModelMatchOptions {
  /** 显式重新执行完整流式 SHA-256 校验（默认在收据匹配且超出 1s 文件系统时间戳窗口时免重算）。 */
  verifyIntegrity?: boolean;
}

export interface SharedModelNamespaceCache {
  match(request: RequestInfo | URL, options?: SharedModelMatchOptions): Promise<Response | undefined>;
  put(request: RequestInfo | URL, response: Response): Promise<void>;
  putWithProgress(request: RequestInfo | URL, response: Response, onProgress?: (loaded: number, total?: number) => void): Promise<void>;
}

export interface SharedModelNamespaceCacheOptions {
  resolveIdentity: (request: RequestInfo | URL) => SharedModelEntryIdentity | undefined;
  permissionErrorMessage?: string;
  defaultMaxBytes?: number;
}

export interface FreshWrittenReceipt {
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string;
}

export const SHARED_ROOT_FOLDER = 'FluentRead';
export const METADATA_SUFFIX = '.fluentread.json';
export const DEFAULT_SHARE_PERMISSION_ERROR = '共享模型目录需要重新授权，请在设置中重新选择同一文件夹';
export const DEFAULT_MAX_SHARED_MODEL_FILE_BYTES = 384 * 1024 * 1024;
export const SHARED_MODEL_NAMESPACE_SET = new Set<string>(SHARED_MODEL_NAMESPACES);

const DATABASE_NAME = 'fluentread-video-shared-models';
const DATABASE_VERSION = 1;
const HANDLE_STORE = 'directories';
const HANDLE_KEY = 'whisper-model-directory';
const IDB_OPERATION_TIMEOUT_MS = 5_000;
const MAX_FRESH_WRITTEN_RECEIPTS = 512;

let cachedDirectoryHandle: FileSystemDirectoryHandle | undefined;
let cachedDirectoryLoaded = false;
let cachedDirectoryIndexedDb: IDBFactory | undefined;
let inFlightDirectoryRead: Promise<FileSystemDirectoryHandle | undefined> | undefined;
let directoryCacheGeneration = 0;
export const freshWrittenReceipts = new Map<string, FreshWrittenReceipt>();

/** 将 IndexedDB 请求包装为带超时保护的 Promise，避免数据库卡死阻塞 UI。 */
function requestResult<T>(request: IDBRequest<T>, timeoutMs = IDB_OPERATION_TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('读取共享模型目录授权超时，请重试')), timeoutMs);
    const finish = (callback: () => void) => {
      clearTimeout(timer);
      callback();
    };
    request.onsuccess = () => finish(() => resolve(request.result));
    request.onerror = () => finish(() => reject(request.error || new Error('无法读取共享模型目录授权')));
  });
}

/** 打开保存共享目录授权句柄的 IndexedDB 数据库，并在超时迟到打开时立即关闭连接。 */
function openDirectoryDatabase(timeoutMs = IDB_OPERATION_TIMEOUT_MS): Promise<IDBDatabase> {
  // 步骤 1：检查 IndexedDB 环境支持并登记超时保护。
  if (typeof indexedDB === 'undefined') return Promise.reject(new Error('当前浏览器不支持保存共享目录授权'));
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(new Error('打开共享模型目录授权超时，请重试'));
    }, timeoutMs);
    const finish = (callback: () => void) => {
      clearTimeout(timer);
      callback();
    };
    // 步骤 2：发起数据库打开请求并确保目标对象仓已创建。
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(HANDLE_STORE)) request.result.createObjectStore(HANDLE_STORE);
    };
    request.onblocked = () => finish(() => reject(new Error('共享模型目录授权数据库被占用，请重试')));
    // 步骤 3：若已超时则立即关闭迟到连接；否则绑定版本变更关闭钩子并返回数据库句柄。
    request.onsuccess = () => {
      const database = request.result;
      if (timedOut) {
        database.close();
        return;
      }
      database.onversionchange = () => database.close();
      finish(() => resolve(database));
    };
    request.onerror = () => finish(() => reject(request.error || new Error('无法打开共享模型目录授权')));
  });
}

/** 生成共享模型文件在内存校验收据表中的唯一索引键。 */
export function receiptKeyForIdentity(identity: SharedModelEntryIdentity): string {
  return `${identity.namespace}/${identity.folder}/${identity.revision}/${identity.file}`;
}

/** 记录刚完成流式哈希写入的文件收据，超出上限时淘汰最早条目。 */
export function recordFreshWrittenReceipt(identity: SharedModelEntryIdentity, receipt: FreshWrittenReceipt): void {
  const key = receiptKeyForIdentity(identity);
  freshWrittenReceipts.delete(key);
  if (freshWrittenReceipts.size >= MAX_FRESH_WRITTEN_RECEIPTS) {
    const oldest = freshWrittenReceipts.keys().next().value;
    freshWrittenReceipts.delete(oldest!);
  }
  freshWrittenReceipts.set(key, receipt);
}

/** 失效目录句柄内存缓存并递增代次，防止在途旧读取回填覆盖最新写入。 */
function invalidateDirectoryCache(): void {
  directoryCacheGeneration += 1;
  cachedDirectoryHandle = undefined;
  cachedDirectoryLoaded = false;
  cachedDirectoryIndexedDb = undefined;
  inFlightDirectoryRead = undefined;
}

/** 清空内存缓存的共享目录句柄与刚写入校验收据（用于测试或存储环境切换）。 */
export function resetSharedModelDirectoryCache(): void {
  invalidateDirectoryCache();
  freshWrittenReceipts.clear();
}

/** 从内存缓存或 IndexedDB 读取已授权的共享目录句柄，并以代次保护防并发写入竞争。 */
async function readStoredDirectory(): Promise<FileSystemDirectoryHandle | undefined> {
  // 步骤 1：优先命中同一 IndexedDB 实例的内存缓存或复用在途读取。
  const currentIdb = indexedDB;
  if (cachedDirectoryLoaded && cachedDirectoryIndexedDb === currentIdb) {
    return cachedDirectoryHandle;
  }
  if (cachedDirectoryIndexedDb !== currentIdb) {
    invalidateDirectoryCache();
  }
  if (inFlightDirectoryRead) return inFlightDirectoryRead;
  // 步骤 2：记录本轮代次并从 IndexedDB 只读事务读取目录句柄。
  const generation = directoryCacheGeneration;
  cachedDirectoryIndexedDb = currentIdb;
  const pending = (async () => {
    const database = await openDirectoryDatabase();
    try {
      let transaction: IDBTransaction;
      try {
        transaction = database.transaction(HANDLE_STORE, 'readonly');
      } catch (error) {
        if (error instanceof DOMException && error.name === 'NotFoundError') return undefined;
        throw error;
      }
      const value = await requestResult(transaction.objectStore(HANDLE_STORE).get(HANDLE_KEY));
      return value && typeof value === 'object' && (value as FileSystemDirectoryHandle).kind === 'directory'
        ? value as FileSystemDirectoryHandle
        : undefined;
    } finally {
      database.close();
    }
  })().then((handle) => {
    // 步骤 3：仅在代次未被写入/失效操作推进时回填缓存，避免旧读取覆盖新授权。
    if (generation === directoryCacheGeneration) {
      if (handle) {
        cachedDirectoryHandle = handle;
        cachedDirectoryLoaded = true;
        cachedDirectoryIndexedDb = currentIdb;
      } else {
        invalidateDirectoryCache();
      }
    }
    return handle;
  }, (error) => {
    if (generation === directoryCacheGeneration) invalidateDirectoryCache();
    throw error;
  }).finally(() => {
    if (inFlightDirectoryRead === pending) inFlightDirectoryRead = undefined;
  });
  inFlightDirectoryRead = pending;
  return pending;
}

/** 持久化或清除共享目录授权句柄，并通过代次校验防止并发覆盖缓存状态。 */
async function writeStoredDirectory(handle: FileSystemDirectoryHandle | undefined): Promise<void> {
  // 步骤 1：立即推进代次并清空旧缓存，阻断此前在途读回填。
  const currentIdb = typeof indexedDB === 'undefined' ? undefined : indexedDB;
  invalidateDirectoryCache();
  const generation = directoryCacheGeneration;
  // 步骤 2：打开数据库并在读写事务中保存或删除授权句柄。
  const database = await openDirectoryDatabase();
  try {
    const transaction = database.transaction(HANDLE_STORE, 'readwrite');
    const completed = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error || new Error('无法保存共享模型目录授权'));
      transaction.onabort = () => reject(transaction.error || new Error('无法保存共享模型目录授权'));
    });
    const request = (handle
      ? transaction.objectStore(HANDLE_STORE).put(handle, HANDLE_KEY)
      : transaction.objectStore(HANDLE_STORE).delete(HANDLE_KEY)) as IDBRequest<unknown>;
    await Promise.all([requestResult(request), completed]);
    // 步骤 3：仅当期间无更新的失效/写入发生时同步更新内存缓存。
    if (generation === directoryCacheGeneration) {
      cachedDirectoryHandle = handle;
      cachedDirectoryLoaded = true;
      cachedDirectoryIndexedDb = currentIdb;
    }
  } catch (error) {
    if (generation === directoryCacheGeneration) invalidateDirectoryCache();
    throw error;
  } finally {
    database.close();
  }
}

/** 检测当前运行时是否同时具备 IndexedDB 与目录选择器能力。 */
export function supportsSharedModelDirectory(): boolean {
  return typeof indexedDB !== 'undefined'
    && typeof window !== 'undefined'
    && typeof (window as DirectoryPickerWindow).showDirectoryPicker === 'function';
}

/** 安全查询共享目录句柄的读写权限状态，不支持或异常时返回 unavailable。 */
export async function queryDirectoryPermission(
  handle: FileSystemDirectoryHandle,
  mode: PermissionMode,
): Promise<SharedModelPermissionState> {
  try {
    const queryPermission = (handle as FileSystemDirectoryHandle & {
      queryPermission?: (descriptor?: {mode?: PermissionMode}) => Promise<SharedModelPermissionState>;
    }).queryPermission;
    return queryPermission ? await queryPermission.call(handle, {mode}) : 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/** 读取当前扩展实例已保存的共享目录句柄；无 IndexedDB 环境直接返回 undefined。 */
export async function getStoredSharedModelDirectoryHandle(): Promise<FileSystemDirectoryHandle | undefined> {
  if (typeof indexedDB === 'undefined') return undefined;
  return readStoredDirectory();
}

/** 查询共享模型目录的支持情况、是否已配置以及当前读写权限状态。 */
export async function getSharedModelDirectoryStatus(): Promise<SharedModelDirectoryStatus> {
  // 步骤 1：先确认运行环境支持能力与是否已持久化授权句柄。
  const supported = supportsSharedModelDirectory();
  if (!supported) return {supported, configured: false, read: 'unavailable', write: 'unavailable'};
  const handle = await readStoredDirectory();
  if (!handle) return {supported, configured: false, read: 'unavailable', write: 'unavailable'};
  // 步骤 2：并行查询只读与读写权限状态并汇总返回。
  const [read, write] = await Promise.all([
    queryDirectoryPermission(handle, 'read'),
    queryDirectoryPermission(handle, 'readwrite'),
  ]);
  return {supported, configured: true, read, write};
}

/** 只在设置页按钮点击时打开系统目录选择器，不在页面加载或模型下载时弹出授权。 */
export async function chooseSharedModelDirectory(): Promise<SharedModelDirectoryStatus> {
  if (!supportsSharedModelDirectory()) throw new Error('当前浏览器不支持共享模型目录');
  const picker = (window as DirectoryPickerWindow).showDirectoryPicker;
  const handle = await picker!.call(window, {mode: 'readwrite'});
  await writeStoredDirectory(handle);
  const [read, write] = await Promise.all([
    queryDirectoryPermission(handle, 'read'),
    queryDirectoryPermission(handle, 'readwrite'),
  ]);
  return {supported: true, configured: true, read, write};
}

/** 仅忘记当前扩展实例中的授权；共享目录里的模型由用户自行管理，绝不递归删除。 */
export async function disconnectSharedModelDirectory(): Promise<void> {
  await writeStoredDirectory(undefined);
}
