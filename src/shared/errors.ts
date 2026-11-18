import type { FileError, FileErrorCode } from './types';

/** Error-code -> user-facing copy (TODO 01-08). */
const MESSAGES: Record<FileErrorCode, string> = {
  NOT_FOUND: '文件不存在或已被移动。',
  PERMISSION_DENIED: '没有权限访问该文件或目录。',
  UNSUPPORTED_TYPE: '不支持的文件类型。',
  INVALID_UTF8: '文件不是有效的 UTF-8 编码,已拒绝编辑以保护内容。',
  FILE_TOO_LARGE: '文件超出内嵌查看上限,请使用外部程序打开。',
  EXTERNAL_MODIFICATION: '文件已在磁盘上被外部修改。',
  DISK_FULL: '磁盘空间不足,保存失败;原文件保持完整。',
  ATOMIC_REPLACE_FAILED: '安全替换失败,原文件保持完整。',
  INVALID_PATH: '路径无效。',
  ASSET_OUTSIDE_ROOT: '引用的本地资源越界,已拒绝读取。',
  ASSET_TYPE_DENIED: '资源类型不被允许。',
  NOT_AUTHORIZED: '该路径未被授权,请通过打开对话框或拖放访问文件。',
  PATH_EXISTS: '目标文件已存在,需要确认是否覆盖。',
  UNKNOWN: '发生未知错误。',
};

export function describeFileError(err: FileError): string {
  return `${MESSAGES[err.code] ?? MESSAGES.UNKNOWN}${err.message ? `(${err.message})` : ''}`;
}

export function isRecoverable(err: FileError): boolean {
  return err.recoverable;
}
