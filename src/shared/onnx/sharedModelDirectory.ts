/**
 * @file src/shared/onnx/sharedModelDirectory.ts
 * 文件职责：为全端侧本地模型提供多命名空间跨浏览器共享目录仓的统一门面，组合授权存储、流式校验缓存与分区清单维护能力。
 * 主要内容：重新导出授权持久化、状态查询与路径校验接口；实现带进度边写边算 SHA-256 落盘的 createSharedModelNamespaceCache、openSharedModelNamespaceCache、分区清单统计 inspectSharedModelDirectory 与按命名空间清理 clearSharedModelNamespace。
 * 模块边界：本文件属于 shared/onnx 底层基础设施，仅依赖纯哈希库与同目录 store/integrity 模块，不依赖 core、features 或应用层配置，也不主动触发目录选择弹窗。
 */

import {sha256} from '@noble/hashes/sha256';
import {bytesToHex} from '@noble/hashes/utils';
import {
  canTrustWarmReceipt,
  isMissingFile,
  isValidIdentity,
  isValidSharedModelPathSegment,
  readMetadata,
  resolveEntryDirectory,
  verifiedResponse,
  writeText,
} from './sharedModelDirectoryIntegrity';
import {
  DEFAULT_MAX_SHARED_MODEL_FILE_BYTES,
  DEFAULT_SHARE_PERMISSION_ERROR,
  freshWrittenReceipts,
  getStoredSharedModelDirectoryHandle,
  METADATA_SUFFIX,
  queryDirectoryPermission,
  receiptKeyForIdentity,
  recordFreshWrittenReceipt,
  SHARED_MODEL_NAMESPACE_SET,
  SHARED_MODEL_NAMESPACES,
  SHARED_ROOT_FOLDER,
  type SharedModelDirectoryInventory,
  type SharedModelEntryMetadata,
  type SharedModelMatchOptions,
  type SharedModelNamespace,
  type SharedModelNamespaceCache,
  type SharedModelNamespaceCacheOptions,
  type SharedModelPermissionState,
} from './sharedModelDirectoryStore';

export {
  chooseSharedModelDirectory,
  DEFAULT_MAX_SHARED_MODEL_FILE_BYTES,
  disconnectSharedModelDirectory,
  getSharedModelDirectoryStatus,
  getStoredSharedModelDirectoryHandle,
  resetSharedModelDirectoryCache,
  SHARED_MODEL_NAMESPACES,
  supportsSharedModelDirectory,
  type SharedModelDirectoryInventory,
  type SharedModelDirectoryStatus,
  type SharedModelEntryIdentity,
  type SharedModelEntryMetadata,
  type SharedModelMatchOptions,
  type SharedModelNamespace,
  type SharedModelNamespaceCache,
  type SharedModelNamespaceCacheOptions,
  type SharedModelNamespaceSummary,
  type SharedModelPermissionState,
} from './sharedModelDirectoryStore';
export {isValidSharedModelPathSegment};

type IterableDirectoryHandle = FileSystemDirectoryHandle & {
  values?: () => AsyncIterable<FileSystemHandle>;
};

/** 为指定命名空间与地址映射策略创建流式校验共享缓存端口。 */
export function createSharedModelNamespaceCache(
  handle: FileSystemDirectoryHandle,
  options: SharedModelNamespaceCacheOptions,
): SharedModelNamespaceCache {
  // 步骤 1：初始化权限探测缓存，避免同一缓存实例内反复调用 queryPermission。
  const permissionError = options.permissionErrorMessage ?? DEFAULT_SHARE_PERMISSION_ERROR;
  const defaultMaxBytes = options.defaultMaxBytes ?? DEFAULT_MAX_SHARED_MODEL_FILE_BYTES;
  let readPermission: Promise<SharedModelPermissionState> | undefined;
  let writePermission: Promise<SharedModelPermissionState> | undefined;
  const canRead = () => readPermission ||= queryDirectoryPermission(handle, 'read');
  const canWrite = () => writePermission ||= queryDirectoryPermission(handle, 'readwrite');

  // 步骤 2：实现读取命中路径，热收据可信时直出文件流，否则边读边验 SHA-256。
  const match = async (request: RequestInfo | URL, matchOptions?: SharedModelMatchOptions): Promise<Response | undefined> => {
    const identity = options.resolveIdentity(request);
    if (!identity || !isValidIdentity(identity) || await canRead() !== 'granted') return undefined;
    const maxBytes = identity.maxBytes ?? defaultMaxBytes;
    try {
      const metadata = await readMetadata(handle, identity, maxBytes);
      if (!metadata) return undefined;
      const {directory, name} = await resolveEntryDirectory(handle, identity, false);
      const fileHandle = await directory.getFileHandle(name);
      const file = await fileHandle.getFile();
      if (!file.size || file.size !== metadata.bytes) return undefined;
      if (canTrustWarmReceipt(file, metadata, identity, matchOptions)) {
        return new Response(file.stream(), {
          headers: {'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size)},
        });
      }
      return verifiedResponse(file, metadata, async () => {
        freshWrittenReceipts.delete(receiptKeyForIdentity(identity));
        if (await canWrite() !== 'granted') return;
        await directory.removeEntry(`${name}${METADATA_SUFFIX}`).catch(() => undefined);
      });
    } catch (error) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  };

  // 步骤 3：实现流式写入路径，校验 HTTP 状态与长度上限，边写边算哈希并记录热收据。
  const putWithProgress = async (
    request: RequestInfo | URL,
    response: Response,
    onProgress?: (loaded: number, total?: number) => void,
  ): Promise<void> => {
    const identity = options.resolveIdentity(request);
    if (!identity || !isValidIdentity(identity)) throw new Error('不支持写入此共享模型文件');
    if (await canWrite() !== 'granted') throw new Error(permissionError);
    if (response.status !== 200 || !response.body || /text\/html/iu.test(response.headers.get('Content-Type') || '')) {
      throw new Error('共享模型文件响应无效，请重试下载');
    }
    const expectedLength = Number(response.headers.get('Content-Length'));
    const encoded = Boolean(response.headers.get('Content-Encoding'));
    const total = !encoded && Number.isSafeInteger(expectedLength) && expectedLength > 0 ? expectedLength : undefined;
    const maximum = identity.maxBytes ?? defaultMaxBytes;
    if (total !== undefined && total > maximum) throw new Error('共享模型文件超过大小限制');

    const {directory, name} = await resolveEntryDirectory(handle, identity, true);
    const fileHandle = await directory.getFileHandle(name, {create: true});
    const writable = await fileHandle.createWritable();
    const reader = response.body.getReader();
    const hash = sha256.create();
    let loaded = 0;
    try {
      onProgress?.(0, total);
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        loaded += chunk.value.byteLength;
        if (loaded > maximum || total !== undefined && loaded > total) throw new Error('共享模型文件超过大小限制');
        hash.update(chunk.value);
        await writable.write(chunk.value);
        onProgress?.(loaded, total);
      }
      if (!loaded || total !== undefined && loaded !== total) throw new Error('共享模型文件长度不完整，请重试');
      await writable.close();
    } catch (error) {
      await reader.cancel(error).catch(() => undefined);
      await writable.abort().catch(() => undefined);
      throw error;
    }
    const writtenFile = await fileHandle.getFile().catch(() => undefined);
    const lastModified = writtenFile && Number.isFinite(writtenFile.lastModified) && writtenFile.lastModified > 0
      ? writtenFile.lastModified
      : undefined;
    const metadata: SharedModelEntryMetadata = {
      schema: 1,
      namespace: identity.namespace,
      modelId: identity.modelId,
      revision: identity.revision,
      file: identity.file,
      bytes: loaded,
      sha256: bytesToHex(hash.digest()),
      ...(lastModified !== undefined ? {lastModified} : {}),
    };
    const metadataHandle = await directory.getFileHandle(`${name}${METADATA_SUFFIX}`, {create: true});
    await writeText(metadataHandle, JSON.stringify(metadata));
    recordFreshWrittenReceipt(identity, {
      size: loaded,
      mtimeMs: lastModified ?? -1,
      sha256: metadata.sha256,
    });
  };

  return {
    match,
    put: (request, response) => putWithProgress(request, response),
    putWithProgress,
  };
}

/** 读取已持久化的共享目录句柄并按命名空间打开缓存；未配置或不支持时返回 undefined。 */
export async function openSharedModelNamespaceCache(
  options: SharedModelNamespaceCacheOptions,
): Promise<SharedModelNamespaceCache | undefined> {
  const handle = await getStoredSharedModelDirectoryHandle();
  return handle ? createSharedModelNamespaceCache(handle, options) : undefined;
}

/** 构造四个共享命名空间全部归零的初始清单对象。 */
function createEmptyInventory(): SharedModelDirectoryInventory {
  return {
    totalFiles: 0,
    totalBytes: 0,
    namespaces: {
      whisper: {namespace: 'whisper', files: 0, bytes: 0, models: []},
      translation: {namespace: 'translation', files: 0, bytes: 0, models: []},
      tts: {namespace: 'tts', files: 0, bytes: 0, models: []},
      ocr: {namespace: 'ocr', files: 0, bytes: 0, models: []},
    },
  };
}

/** 递归遍历命名空间目录并累计合法 `.fluentread.json` 元数据记录的模型与字节数。 */
async function scanNamespaceDirectory(
  directory: FileSystemDirectoryHandle,
  models: Set<string>,
  counter: {files: number; bytes: number},
): Promise<void> {
  // 步骤 1：确认目录句柄支持异步迭代。
  const values = (directory as IterableDirectoryHandle).values;
  if (!values) return;
  // 步骤 2：深度遍历子目录并校验每个元数据文件的 schema、体积与 SHA-256。
  for await (const entry of values.call(directory)) {
    if (entry.kind === 'directory') {
      await scanNamespaceDirectory(entry as FileSystemDirectoryHandle, models, counter);
      continue;
    }
    if (!entry.name.endsWith(METADATA_SUFFIX)) continue;
    try {
      const file = await (entry as FileSystemFileHandle).getFile();
      const metadata = JSON.parse(await file.text()) as Partial<SharedModelEntryMetadata>;
      if (metadata.schema !== 1
        || typeof metadata.modelId !== 'string'
        || !metadata.modelId
        || !Number.isSafeInteger(metadata.bytes)
        || metadata.bytes! <= 0
        || typeof metadata.sha256 !== 'string'
        || !/^[a-f0-9]{64}$/u.test(metadata.sha256)) {
        continue;
      }
      counter.files += 1;
      counter.bytes += metadata.bytes!;
      models.add(metadata.modelId);
    } catch {
      // 损坏或无法读取的单个清单文件跳过统计，不阻塞其余分区扫描。
    }
  }
}

/** 扫描 FluentRead/{whisper,translation,tts,ocr} 各分区已校验模型文件清单与字节统计。 */
export async function inspectSharedModelDirectory(
  explicitHandle?: FileSystemDirectoryHandle,
): Promise<SharedModelDirectoryInventory> {
  // 步骤 1：获取目录句柄并确认已授予只读权限。
  const inventory = createEmptyInventory();
  const handle = explicitHandle ?? await getStoredSharedModelDirectoryHandle();
  if (!handle || await queryDirectoryPermission(handle, 'read') !== 'granted') return inventory;

  // 步骤 2：定位 FluentRead 根目录；不存在时视为暂无共享模型。
  let rootDirectory: FileSystemDirectoryHandle;
  try {
    rootDirectory = await handle.getDirectoryHandle(SHARED_ROOT_FOLDER, {create: false});
  } catch (error) {
    if (isMissingFile(error)) return inventory;
    throw error;
  }

  // 步骤 3：逐个命名空间扫描并汇总总文件数与总字节数。
  for (const namespace of SHARED_MODEL_NAMESPACES) {
    let namespaceDirectory: FileSystemDirectoryHandle;
    try {
      namespaceDirectory = await rootDirectory.getDirectoryHandle(namespace, {create: false});
    } catch (error) {
      if (isMissingFile(error)) continue;
      throw error;
    }
    const models = new Set<string>();
    const counter = {files: 0, bytes: 0};
    await scanNamespaceDirectory(namespaceDirectory, models, counter);
    inventory.namespaces[namespace] = {
      namespace,
      files: counter.files,
      bytes: counter.bytes,
      models: [...models].sort(),
    };
    inventory.totalFiles += counter.files;
    inventory.totalBytes += counter.bytes;
  }
  return inventory;
}

/** 按指定命名空间递归清理 FluentRead/<namespace> 分区；未授权写权限时拒绝操作。 */
export async function clearSharedModelNamespace(
  namespace: SharedModelNamespace,
  explicitHandle?: FileSystemDirectoryHandle,
): Promise<boolean> {
  // 步骤 1：校验命名空间并核实目标目录具备读写权限。
  if (!SHARED_MODEL_NAMESPACE_SET.has(namespace)) throw new Error('不支持的共享模型分区');
  const handle = explicitHandle ?? await getStoredSharedModelDirectoryHandle();
  if (!handle) return false;
  if (await queryDirectoryPermission(handle, 'readwrite') !== 'granted') {
    throw new Error(DEFAULT_SHARE_PERMISSION_ERROR);
  }
  // 步骤 2：定位 FluentRead 根目录，递归删除指定分区并同步清除对应内存热收据。
  let rootDirectory: FileSystemDirectoryHandle;
  try {
    rootDirectory = await handle.getDirectoryHandle(SHARED_ROOT_FOLDER, {create: false});
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
  try {
    await rootDirectory.removeEntry(namespace, {recursive: true});
    const prefix = `${namespace}/`;
    for (const key of freshWrittenReceipts.keys()) {
      if (key.startsWith(prefix)) freshWrittenReceipts.delete(key);
    }
    return true;
  } catch (error) {
    if (isMissingFile(error)) return false;
    throw error;
  }
}
