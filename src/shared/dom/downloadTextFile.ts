/**
 * @file src/shared/dom/downloadTextFile.ts
 * 文件职责：为用户主动导出的文本创建临时下载地址，并在成功和失败路径释放该地址。
 * 主要内容：保持下载后的短延迟以供浏览器读取；同步启动或计时器登记失败时立即尝试撤销并保留原错误。
 * 模块边界：不决定导出内容、用户确认、生命周期或成功提示；调用方负责授权和反馈。
 */
/** 创建临时 Blob 下载链接触发文本文件下载，并在成功延迟或同步异常路径安全释放 URL。 */
export function downloadTextFile(name: string, body: string, type: string): number {
    // 步骤 1：构造 Blob 与对象 URL，并定义吞掉清理异常的释放函数以保护原错误。
    const blob = new Blob([body], {type});
    const url = URL.createObjectURL(blob);
    const revoke = () => {try {URL.revokeObjectURL(url);} catch { /* 清理失败不能覆盖原始导出错误。 */ }};
    // 步骤 2：触发隐藏锚点下载并延迟释放 URL；同步异常时立即撤销并原样抛出。
    try {
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = name;
        anchor.click();
        window.setTimeout(revoke, 1000);
        return blob.size;
    } catch (error) {
        revoke();
        throw error;
    }
}
