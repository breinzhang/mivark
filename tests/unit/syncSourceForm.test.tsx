import { fireEvent, render } from '@testing-library/react';
import { expect, it } from 'vitest';
import { SourceForm } from '../../src/features/sync/SourceForm';
import { t } from '../../src/shared/i18n/locale';

it('applies WebDAV presets and requires explicit permission for HTTP', () => {
  const form = render(<SourceForm source={null} close={() => {}} />);
  const type = form.getByLabelText(t('syncSourceType'));
  expect(type.querySelectorAll('option')).toHaveLength(2);
  fireEvent.change(type, { target: { value: 'webdav' } });
  const preset = form.getByLabelText(t('syncPreset'));
  fireEvent.change(preset, { target: { value: 'nutstore' } });
  const endpoint = form.getByLabelText(t('syncEndpoint'));
  expect(endpoint).toHaveValue('https://dav.jianguoyun.com/dav/');
  expect(form.getByLabelText(t('syncDisableDepth'))).toBeChecked();
  expect(form.getByLabelText(t('syncRpm'))).toHaveValue(20);
  expect(form.getByLabelText(t('syncPassword'))).toHaveAttribute('type', 'password');
  fireEvent.change(preset, { target: { value: 'nextcloud' } });
  expect(form.getByText('https://HOST/remote.php/dav/files/USERNAME/')).toBeVisible();
  expect(form.getByLabelText(t('syncDisableDepth'))).not.toBeChecked();
  fireEvent.change(endpoint, { target: { value: 'http://127.0.0.1:18080' } });
  expect(endpoint).toBeInvalid();
  fireEvent.click(form.getByLabelText(t('syncAllowHttp')));
  expect(endpoint).toBeValid();
  expect(form.getByRole('alert')).toHaveTextContent(t('syncHttpWarning'));
  form.unmount();
});
