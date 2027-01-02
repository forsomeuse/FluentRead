/**
 * @file src/shared/onnx/sharedModelDirectoryIntegrity.ts
 * 文件职责：为跨浏览器共享模型目录提供路径安全校验、元数据读写、热收据可信度判定与边读边算流式 SHA-256 校验能力。
 * 主要内容：实现单段路径防穿越校验、嵌套目录定位、元数据 schema 与哈希格式校验、基于 1s mtime 粒度保护的 racily-clean 热收据判定、流式校验 Response 包装与可中止的文本落盘写入。
 * 模块边界：仅依赖纯 SHA-256 哈希库与同目录 store 常量/类型，不操作 IndexedDB、不主动创建目录选择 UI，也不管理命名空间统计清单。
 */

import {sha256} from '@noble/hashes/sha256';
import {bytesToHex} from '@noble/hashes/utils';
import {
  freshWrittenReceipts,
  METADATA_SUFFIX,
  receiptKeyForIdentity,
  SHARED_MODEL_NAMESPACE_SET,
  SHARED_ROOT_FOLDER,
  type SharedModelEntryIdentity,
  type SharedModelEntryMetadata,
  type SharedModelMatchOptions,
} from './sharedModelDirectoryStore';

const RECEIPT_MTIME_GRANULARITY_MS = 1_000;

/** 校验共享目录子路径段，拦截空段、相对跳转与控制字符，防止越界读写。 */
export function isValidSharedModelPathSegment(segment: string): boolean {
  return segment.length > 0
    && segment !== '.'
    && segment !== '..'
    && !/[\\/\u0000-\u001f]/u.test(segment);
}

/** 校验共享模型条目身份对象是否属于允许的命名空间且路径段全部合法。 */
export function isValidIdentity(identity: SharedModelEntryIdentity): boolean {
  if (!SHARED_MODEL_NAMESPACE_SET.has(identity.namespace)) return false;
  return isValidSharedModelPathSegment(identity.folder)
    && isValidSharedModelPathSegment(identity.revision)
    && identity.file.split('/').every(isValidSharedModelPathSegment);
}

/** 判断文件系统异常是否为文件或目录不存在（NotFoundError）。 */
export function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'name' in error && error.name === 'NotFoundError');
}

/** 按 `FluentRead/<namespace>/<folder>/<revision>/...` 解析目标文件所在父目录与文件名。 */
export async function resolveEntryDirectory(
  root: FileSystemDirectoryHandle,
  identity: SharedModelEntryIdentity,
  create: boolean,
): Promise<{directory: FileSystemDirectoryHandle; name: string}> {
  let directory = root;
  const segments = [
    SHARED_ROOT_FOLDER,
    identity.namespace,
    identity.folder,
    identity.revision,
    ...identity.file.split('/').slice(0, -1),
  ];
  for (const segment of segments) {
    directory = await directory.getDirectoryHandle(segment, {create});
  }
  return {directory, name: identity.file.split('/').at(-1)!};
}

/** 读取并严格校验模型旁路元数据文件；缺失或格式损坏时返回 undefined。 */
export async function readMetadata(
  handle: FileSystemDirectoryHandle,
  identity: SharedModelEntryIdentity,
  maxBytes: number,
): Promise<SharedModelEntryMetadata | undefined> {
  try {
    // 步骤 1：定位并解析旁路 JSON 元数据文件。
    const {directory, name} = await resolveEntryDirectory(handle, identity, false);
    const metadataHandle = await directory.getFileHandle(`${name}${METADATA_SUFFIX}`);
    const metadata = JSON.parse(await (await metadataHandle.getFile()).text()) as Partial<SharedModelEntryMetadata>;
    // 步骤 2：校验 schema 版本、身份字段、字节上限、SHA-256 摘要格式与时间戳合法性。
    if (metadata.schema !== 1
      || (metadata.namespace !== undefined && metadata.namespace !== identity.namespace)
      || metadata.modelId !== identity.modelId
      || metadata.revision !== identity.revision
      || metadata.file !== identity.file
      || !Number.isSafeInteger(metadata.bytes)
      || metadata.bytes! <= 0
      || metadata.bytes! > maxBytes
      || typeof metadata.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/u.test(metadata.sha256)
      || (metadata.lastModified !== undefined && (!Number.isFinite(metadata.lastModified) || metadata.lastModified < 0))) {
      return undefined;
    }
    return metadata as SharedModelEntryMetadata;
  } catch (error) {
    if (isMissingFile(error) || error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** 判断本地文件是否可安全命中热收据免重算 SHA-256（遵循 1s racily-clean 防护规则）。 */
export function canTrustWarmReceipt(
  file: File,
  metadata: SharedModelEntryMetadata,
  identity: SharedModelEntryIdentity,
  options?: SharedModelMatchOptions,
): boolean {
  // 步骤 1：调用方强制要求校验完整性时始终重算哈希。
  if (options?.verifyIntegrity) return false;
  // 步骤 2：优先核对当前进程刚写入的内存收据（大小、哈希与 mtime 精确匹配）。
  const freshReceipt = freshWrittenReceipts.get(receiptKeyForIdentity(identity));
  if (freshReceipt
    && freshReceipt.size === metadata.bytes
    && freshReceipt.size === file.size
    && freshReceipt.sha256 === metadata.sha256
    && freshReceipt.mtimeMs > 0
    && file.lastModified === freshReceipt.mtimeMs) {
    return true;
  }
  // 步骤 3：跨会话持久元数据需 mtime 精确匹配且距写入超过 1s 粒度窗口。
  if (metadata.lastModified === undefined || metadata.lastModified <= 0) return false;
  if (file.lastModified !== metadata.lastModified) return false;
  return Date.now() - metadata.lastModified >= RECEIPT_MTIME_GRANULARITY_MS;
}

/** 将磁盘文件包装为边读边算 SHA-256 的流式 Response，校验失败时触发清理回调并报错中止流。 */
export function verifiedResponse(
  file: File,
  metadata: SharedModelEntryMetadata,
  onIntegrityFailure: () => Promise<void>,
): Response {
  // 步骤 1：建立文件流读取器与增量 SHA-256 哈希状态。
  const reader = file.stream().getReader();
  const hash = sha256.create();
  let cancelled = false;
  // 步骤 2：在ReadableStream pull 中逐块更新哈希并透传，结束时比对摘要。
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const chunk = await reader.read();
        if (cancelled) return;
        if (chunk.done) {
          if (bytesToHex(hash.digest()) !== metadata.sha256) {
            await onIntegrityFailure();
            controller.error(new Error('共享模型文件校验失败，请重新下载或迁移模型'));
            return;
          }
          controller.close();
          return;
        }
        hash.update(chunk.value);
        controller.enqueue(chunk.value);
      } catch (error) {
        controller.error(error);
      }
    },
    async cancel(reason) {
      cancelled = true;
      await reader.cancel(reason);
    },
  });
  return new Response(body, {
    headers: {'Content-Type': 'application/octet-stream', 'Content-Length': String(file.size)},
  });
}

/** 将文本内容安全写入文件句柄，失败时尽力中止可写流以避免半写状态。 */
export async function writeText(handle: FileSystemFileHandle, value: string): Promise<void> {
  const writable = await handle.createWritable();
  try {
    await writable.write(value);
    await writable.close();
  } catch (error) {
    await writable.abort().catch(() => undefined);
    throw error;
  }
}
