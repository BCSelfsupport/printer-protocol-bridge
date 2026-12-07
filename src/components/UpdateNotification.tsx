import { useState, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Download, Loader2, X } from 'lucide-react';
import { Progress } from '@/components/ui/progress';
import '@/types/electron.d.ts';

export function UpdateNotification() {
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [updateReady, setUpdateReady] = useState(false);
  const [version, setVersion] = useState('');
  const [dismissed, setDismissed] = useState(false);
  const [downloadPercent, setDownloadPercent] = useState(0);
  const [downloadSpeed, setDownloadSpeed] = useState(0);
  const [installing, setInstalling] = useState(false);
  const [installError, setInstallError] = useState('');

  useEffect(() => {
    if (typeof window === 'undefined' || !window.electronAPI) return;

    let mounted = true;
    const electronAPI = window.electronAPI;

    // Query cached state to catch updates that fired before React mounted.
    electronAPI.app.getUpdateState().then((state) => {
      if (!mounted) return;
      if (state?.stage === 'downloading' && state.info) {
        setUpdateAvailable(true);
        setVersion(state.info.version);
        if (state.progress) {
          setDownloadPercent(Math.round(state.progress.percent));
          setDownloadSpeed(state.progress.bytesPerSecond);
        }
      } else if (state?.stage === 'ready' && state.info) {
        setUpdateAvailable(true);
        setUpdateReady(true);
        setVersion(state.info.version);
      } else if (state?.stage === 'installing' && state.info) {
        setUpdateAvailable(true);
        setUpdateReady(true);
        setInstalling(true);
        setVersion(state.info.version);
      }
    }).catch(() => {});

    const removeAvailable = electronAPI.onUpdateAvailable((info) => {
      setUpdateAvailable(true);
      setVersion(info.version);
    });
    const removeProgress = electronAPI.onUpdateDownloadProgress((progress) => {
      setDownloadPercent(Math.round(progress.percent));
      setDownloadSpeed(progress.bytesPerSecond);
    });
    const removeDownloaded = electronAPI.onUpdateDownloaded((info) => {
      setUpdateReady(true);
      setVersion(info.version);
    });
    const removeInstallError = electronAPI.onUpdateInstallError((message) => {
      setInstalling(false);
      setInstallError(message);
    });

    return () => {
      mounted = false;
      removeAvailable();
      removeProgress();
      removeDownloaded();
      removeInstallError();
    };
  }, []);

  const handleInstall = async () => {
    if (!window.electronAPI || installing) return;

    setInstalling(true);
    setInstallError('');
    try {
      const result = await window.electronAPI.app.installUpdate();
      if (!result.success) {
        setInstalling(false);
        setInstallError(result.error || 'The installer could not be started. Please try again.');
      }
    } catch (error) {
      setInstalling(false);
      setInstallError(error instanceof Error ? error.message : 'The installer could not be started. Please try again.');
    }
  };

  const formatSpeed = (bps: number) => {
    if (bps > 1048576) return `${(bps / 1048576).toFixed(1)} MB/s`;
    if (bps > 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
    return `${bps} B/s`;
  };

  if (dismissed || (!updateAvailable && !updateReady)) {
    return null;
  }

  return (
    <>
      <div className="fixed bottom-4 right-4 z-50 max-w-sm rounded-lg bg-primary p-4 text-primary-foreground shadow-lg animate-in slide-in-from-bottom-5">
        <div className="flex items-start gap-3">
          <Download className="mt-0.5 h-5 w-5 flex-shrink-0" />
          <div className="flex-1">
            <h4 className="font-semibold">
              {updateReady ? 'Update Ready' : 'Downloading Update'}
            </h4>
            {updateReady ? (
              <p className="mt-1 text-sm opacity-90">
                Version {version} is ready. Restart to apply.
              </p>
            ) : (
              <div className="mt-2 space-y-1.5">
                <Progress value={downloadPercent} className="h-2 bg-primary-foreground/20" />
                <p className="text-xs opacity-80">
                  v{version} — {downloadPercent}% · {formatSpeed(downloadSpeed)}
                </p>
              </div>
            )}
            {installError && (
              <p role="alert" className="mt-2 text-sm font-medium">
                {installError}
              </p>
            )}
            {updateReady && (
              <Button
                variant="secondary"
                size="sm"
                className="mt-3 min-w-44"
                onClick={handleInstall}
                disabled={installing}
              >
                {installing ? (
                  <><Loader2 className="animate-spin" />Preparing installer…</>
                ) : (
                  'Restart & Update'
                )}
              </Button>
            )}
          </div>
          {!installing && (
            <button
              aria-label="Dismiss update notification"
              onClick={() => setDismissed(true)}
              className="opacity-70 transition-opacity hover:opacity-100"
            >
              <X className="h-4 w-4" />
            </button>
          )}
        </div>
      </div>

      <AlertDialog open={installing}>
        <AlertDialogContent
          onEscapeKeyDown={(event) => event.preventDefault()}
          className="max-w-md"
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2">
              <Loader2 className="h-5 w-5 animate-spin text-primary" />
              Preparing your update
            </AlertDialogTitle>
            <AlertDialogDescription asChild>
              <div className="space-y-3">
                <p>CodeSync will close and the Windows installer will open. This can take a minute.</p>
                <Progress value={100} className="h-2 animate-pulse" aria-label="Preparing installer" />
                <p>When the installer appears, follow the prompts to choose the installation options and finish the update.</p>
              </div>
            </AlertDialogDescription>
          </AlertDialogHeader>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
