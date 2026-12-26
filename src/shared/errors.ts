import { t } from './i18n/locale';
import type { MessageKey } from './i18n/messages';
import type { FileError, FileErrorCode } from './types';

/** Error-code -> user-facing copy (TODO 01-08). */
const MESSAGES: Record<FileErrorCode, MessageKey> = {
  NOT_FOUND: 'errorNotFound',
  PERMISSION_DENIED: 'errorPermissionDenied',
  UNSUPPORTED_TYPE: 'errorUnsupportedType',
  INVALID_UTF8: 'errorInvalidUtf8',
  FILE_TOO_LARGE: 'errorFileTooLarge',
  EXTERNAL_MODIFICATION: 'errorExternalModification',
  DISK_FULL: 'errorDiskFull',
  ATOMIC_REPLACE_FAILED: 'errorAtomicReplaceFailed',
  INVALID_PATH: 'errorInvalidPath',
  ASSET_OUTSIDE_ROOT: 'errorAssetOutsideRoot',
  ASSET_TYPE_DENIED: 'errorAssetTypeDenied',
  NOT_AUTHORIZED: 'errorNotAuthorized',
  PATH_EXISTS: 'errorPathExists',
  CONDITION_FAILED: 'errorConditionFailed',
  AUTH_FAILED: 'errorAuthFailed',
  NETWORK_ERROR: 'errorNetworkError',
  UNKNOWN: 'errorUnknown',
};

export function describeFileError(err: FileError): string {
  return `${t(MESSAGES[err.code] ?? MESSAGES.UNKNOWN)}${err.message ? `(${err.message})` : ''}`;
}

export function isRecoverable(err: FileError): boolean {
  return err.recoverable;
}
