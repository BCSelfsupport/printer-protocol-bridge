import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UpdateNotification } from '@/components/UpdateNotification';

function mockReadyUpdate(installUpdate: ReturnType<typeof vi.fn>) {
  const unsubscribe = vi.fn();
  window.electronAPI = {
    app: {
      getUpdateState: vi.fn().mockResolvedValue({
        stage: 'ready',
        info: { version: '0.1.331' },
        progress: null,
      }),
      installUpdate,
    },
    onUpdateAvailable: vi.fn(() => unsubscribe),
    onUpdateDownloadProgress: vi.fn(() => unsubscribe),
    onUpdateDownloaded: vi.fn(() => unsubscribe),
    onUpdateInstallError: vi.fn(() => unsubscribe),
  } as unknown as NonNullable<Window['electronAPI']>;
}

afterEach(() => {
  cleanup();
  delete window.electronAPI;
});

describe('UpdateNotification installation handoff', () => {
  it('starts only one installer while the handoff is in progress', async () => {
    let finishInstall: (value: { success: boolean }) => void = () => {};
    const installUpdate = vi.fn(() => new Promise<{ success: boolean }>((resolve) => {
      finishInstall = resolve;
    }));
    mockReadyUpdate(installUpdate);

    render(<UpdateNotification />);
    const updateButton = await screen.findByRole('button', { name: 'Restart & Update' });
    fireEvent.click(updateButton);

    await waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(1));
    expect(updateButton).toBeDisabled();
    fireEvent.click(updateButton);
    expect(installUpdate).toHaveBeenCalledTimes(1);

    finishInstall({ success: true });
  });

  it('allows another attempt when the installer cannot start', async () => {
    const installUpdate = vi.fn().mockResolvedValue({ success: false, error: 'Installer unavailable' });
    mockReadyUpdate(installUpdate);

    render(<UpdateNotification />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restart & Update' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Installer unavailable');
    const retryButton = screen.getByRole('button', { name: 'Restart & Update' });
    expect(retryButton).toBeEnabled();
    fireEvent.click(retryButton);
    await waitFor(() => expect(installUpdate).toHaveBeenCalledTimes(2));
  });
});
