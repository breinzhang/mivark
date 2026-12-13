import type { MessageKey, Translator } from '../../shared/i18n/messages';
import type { TestStep } from './syncApi';

const steps: Record<string, MessageKey> = {
  connect: 'syncConnect',
  list: 'syncList',
  'write probe object': 'syncWriteProbe',
  'stat probe object': 'syncStatProbe',
  'user metadata': 'syncMetadata',
  'conditional write': 'syncConditional',
  'read probe object': 'syncReadProbe',
  'delete probe object': 'syncDeleteProbe',
};

export function syncErrorText(t: Translator, message: string) {
  if (message.includes('localRootMissing')) return t('syncNoRoot');
  if (message.includes('localRootEmpty')) return t('syncEmptyRoot');
  if (message.includes('PermissionDenied')) return t('syncAccessDenied');
  if (message.includes('NotFound')) return t('syncMissingObject');
  if (message.includes('ConditionNotMatch')) return t('errorConditionFailed');
  return t('syncFailed');
}

export function stepText(t: Translator, step: TestStep) {
  const label = t(steps[step.name] ?? 'syncTest');
  if (step.ok) return label + ' · ' + t('syncPass');
  const missing =
    step.name === 'user metadata'
      ? 'syncNoMetadata'
      : step.name === 'conditional write'
        ? 'syncNoCondition'
        : null;
  const detail = missing ? t(missing) : syncErrorText(t, step.message);
  return [label, t(missing ? 'syncUnsupported' : 'syncFail'), detail].join(' · ');
}
