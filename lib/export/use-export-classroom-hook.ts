'use client';

import { useCallback } from 'react';
import { saveAs } from 'file-saver';
import { toast } from 'sonner';

import { setExportBusy, useExportBusy } from '@/lib/store/export-busy';
import { useStageStore } from '@/lib/store/stage';
import { useI18n } from '@/lib/hooks/use-i18n';
import { createLogger } from '@/lib/logger';
import { useExporterSdk } from './exporter-sdk-provider';

import { buildClassroomExportZip } from './use-export-classroom';

const log = createLogger('Classroom Export Hook');

export function useExportClassroom() {
  const exporting = useExportBusy('classroomZip');
  const useSdk = useExporterSdk();
  const { t } = useI18n();

  const exportClassroomZip = useCallback(async () => {
    const { stage, scenes } = useStageStore.getState();
    if (!stage?.id || scenes.length === 0) return;

    setExportBusy('classroomZip', true);
    const toastId = toast.loading(t('export.exporting'));

    try {
      const { zip, fileName, inlineFailures, missingAudioCount } = await buildClassroomExportZip(
        stage,
        scenes,
        undefined,
        useSdk,
      );

      saveAs(zip, fileName);

      const partialCount = inlineFailures.length + missingAudioCount;
      if (partialCount > 0) {
        log.warn('Some referenced assets could not be bundled:', {
          inlineFailures,
          missingAudioCount,
        });
        const hosts = [
          ...new Set(
            inlineFailures.map((f) => {
              try {
                return new URL(f.url).host;
              } catch {
                return f.url;
              }
            }),
          ),
        ];
        toast.warning(t('export.inlinePartial', { count: partialCount }), {
          id: toastId,
          description: hosts.length > 0 ? hosts.join(', ') : undefined,
        });
      } else {
        toast.success(t('export.exportSuccess'), { id: toastId });
      }
    } catch (error) {
      log.error('Classroom ZIP export failed:', error);
      toast.error(t('export.exportFailed'), { id: toastId });
    } finally {
      setExportBusy('classroomZip', false);
    }
  }, [t, useSdk]);

  return { exporting, exportClassroomZip };
}
