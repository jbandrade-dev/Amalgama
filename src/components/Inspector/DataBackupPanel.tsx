import React, { useCallback, useEffect, useState } from 'react';
import { VStack } from '@astryxdesign/core/VStack';
import { HStack } from '@astryxdesign/core/HStack';
import { Heading } from '@astryxdesign/core/Heading';
import { Text } from '@astryxdesign/core/Text';
import { Button } from '@astryxdesign/core/Button';
import { Badge } from '@astryxdesign/core/Badge';
import { Token } from '@astryxdesign/core/Token';
import { Divider } from '@astryxdesign/core/Divider';
import { Banner } from '@astryxdesign/core/Banner';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { FileInput } from '@astryxdesign/core/FileInput';
import { List, ListItem } from '@astryxdesign/core/List';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { useToast } from '@astryxdesign/core/Toast';
import { Download, Plus, RotateCcw, Upload } from 'lucide-react';
import {
  ptySocket,
  type BackupInfo,
  type BackupListResponse,
} from '../../services/ptySocket';

const dateFormat = new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'short',
  timeStyle: 'medium',
});

function formatDate(ms: number): string {
  return Number.isFinite(ms) && ms > 0 ? dateFormat.format(new Date(ms)) : 'data desconhecida';
}

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value < 10 ? 1 : 0).replace('.', ',')} ${units[i]}`;
}

export const DataBackupPanel: React.FC = () => {
  const showToast = useToast();

  const [data, setData] = useState<BackupListResponse | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isCreating, setIsCreating] = useState(false);
  const [isRestoring, setIsRestoring] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [isExporting, setIsExporting] = useState(false);
  const [isImporting, setIsImporting] = useState(false);
  const [restoreTarget, setRestoreTarget] = useState<BackupInfo | null>(null);
  const [restoreSafety, setRestoreSafety] = useState<string | null>(null);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [isImportConfirmOpen, setImportConfirmOpen] = useState(false);
  const [importDone, setImportDone] = useState(false);

  const isBusy = isCreating || isRestoring || isCancelling || isExporting || isImporting;

  const load = useCallback(async () => {
    setIsLoading(true);
    setLoadError(null);
    try {
      setData(await ptySocket.listBackups());
    } catch (err: any) {
      setLoadError(err?.message || 'Não foi possível carregar os backups.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const handleCreate = async () => {
    setIsCreating(true);
    setActionError(null);
    try {
      await ptySocket.createBackup();
      showToast({ body: 'Backup criado.', uniqueID: 'backup-created' });
      await load();
    } catch (err: any) {
      setActionError(err?.message || 'Erro ao criar o backup.');
    } finally {
      setIsCreating(false);
    }
  };

  const handleRestore = async () => {
    if (!restoreTarget) return;
    setIsRestoring(true);
    setActionError(null);
    try {
      const res = await ptySocket.restoreBackup(restoreTarget.name);
      setRestoreSafety(res.safetyBackup || '');
      setRestoreTarget(null);
      await load();
    } catch (err: any) {
      setRestoreTarget(null);
      setActionError(err?.message || 'Erro ao restaurar o backup.');
    } finally {
      setIsRestoring(false);
    }
  };

  const handleCancelRestore = async () => {
    setIsCancelling(true);
    setActionError(null);
    try {
      await ptySocket.cancelRestore();
      setRestoreSafety(null);
      await load();
    } catch (err: any) {
      setActionError(err?.message || 'Erro ao cancelar a restauração.');
    } finally {
      setIsCancelling(false);
    }
  };

  const handleExport = async () => {
    setIsExporting(true);
    setActionError(null);
    try {
      const { blob, filename } = await ptySocket.exportBoards();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setActionError(err?.message || 'Erro ao exportar os quadros.');
    } finally {
      setIsExporting(false);
    }
  };

  const handleImport = async () => {
    if (!importFile) return;
    setIsImporting(true);
    setActionError(null);
    try {
      await ptySocket.importBoards(await importFile.text());
      setImportDone(true);
      setImportFile(null);
      // Reload so the page hydrates from the imported server state.
      window.setTimeout(() => window.location.reload(), 800);
    } catch (err: any) {
      setActionError(err?.message || 'Erro ao importar os quadros.');
    } finally {
      setImportConfirmOpen(false);
      setIsImporting(false);
    }
  };

  const backups = data?.backups ?? [];

  return (
    <VStack gap={4}>
      <VStack gap={2}>
        <Heading level={4}>Dados e backups</Heading>
        <Text size="sm" color="secondary">
          Seus quadros e configurações ficam em arquivos locais nesta pasta:
        </Text>
        {data?.dataDir && <Token size="sm" color="gray" label={data.dataDir} />}
        {data && (
          <Text size="xsm" color="secondary">
            Backups automáticos diários, guardados por {data.retentionDays} dias.
          </Text>
        )}
      </VStack>

      {loadError && (
        <Banner
          status="error"
          title="Erro ao carregar backups"
          description={loadError}
          endContent={<Button size="sm" variant="secondary" label="Tentar de novo" onClick={load} />}
        />
      )}

      {actionError && (
        <Banner
          status="error"
          title="Não foi possível concluir a ação"
          description={actionError}
          isDismissable
          onDismiss={() => setActionError(null)}
          dismissLabel="Dispensar"
        />
      )}

      {data?.pendingRestore && (
        <Banner
          status="warning"
          title={`Restauração agendada: ${data.pendingRestore}`}
          description={`Feche e abra o Canvas Infinity para concluir. Os dados do backup são aplicados na próxima inicialização; o que você mudar até lá será perdido.${
            restoreSafety ? ` Backup de segurança do estado atual: ${restoreSafety}` : ''
          }`}
          endContent={
            <Button
              size="sm"
              variant="secondary"
              label="Cancelar restauração"
              isLoading={isCancelling}
              isDisabled={isBusy}
              onClick={handleCancelRestore}
            />
          }
        />
      )}

      <VStack gap={2}>
        <HStack hAlign="between" vAlign="center">
          <HStack gap={2} vAlign="center">
            <Heading level={4}>Backups</Heading>
            <Badge variant="neutral" label={`${backups.length}`} />
          </HStack>
          <Button
            size="sm"
            variant="primary"
            label="Criar backup agora"
            icon={<Plus className="w-3.5 h-3.5" />}
            isLoading={isCreating}
            isDisabled={isBusy}
            onClick={handleCreate}
          />
        </HStack>

        {isLoading && !data ? (
          <Text size="sm" color="secondary">
            Carregando backups...
          </Text>
        ) : backups.length > 0 ? (
          <List density="compact" hasDividers>
            {backups.map((b) => (
              <ListItem
                key={b.name}
                label={formatDate(b.createdAt)}
                description={`${b.name} · ${formatSize(b.sizeBytes)}`}
                endContent={
                  <Button
                    size="sm"
                    variant="secondary"
                    label="Restaurar"
                    icon={<RotateCcw className="w-3.5 h-3.5" />}
                    isDisabled={isBusy}
                    onClick={() => setRestoreTarget(b)}
                  />
                }
              />
            ))}
          </List>
        ) : (
          !loadError && (
            <EmptyState
              isCompact
              title="Nenhum backup ainda"
              description="Crie um backup agora ou aguarde o próximo backup automático."
            />
          )
        )}
      </VStack>

      <Divider />

      <VStack gap={2}>
        <Heading level={4}>Quadros</Heading>
        <Text size="xsm" color="secondary">
          Exporte seus quadros para um arquivo JSON ou importe um arquivo exportado antes.
        </Text>
        <HStack gap={2}>
          <Button
            size="sm"
            variant="secondary"
            label="Exportar quadros (JSON)"
            icon={<Download className="w-3.5 h-3.5" />}
            isLoading={isExporting}
            isDisabled={isBusy}
            onClick={handleExport}
          />
        </HStack>
        <FileInput
          label="Importar quadros (JSON)"
          description="Os quadros atuais serão substituídos pelos do arquivo."
          accept=".json,application/json"
          value={importFile}
          onChange={(f) => {
            setImportFile(Array.isArray(f) ? (f[0] ?? null) : f);
            setImportDone(false);
          }}
          isDisabled={isBusy}
          placeholder="Escolher arquivo .json"
        />
        <HStack>
          <Button
            size="sm"
            variant="secondary"
            label="Importar quadros (JSON)"
            icon={<Upload className="w-3.5 h-3.5" />}
            isDisabled={isBusy || !importFile}
            onClick={() => setImportConfirmOpen(true)}
          />
        </HStack>
        {importDone && (
          <Banner
            status="success"
            title="Quadros importados. Recarregando..."
            endContent={
              <Button
                size="sm"
                variant="secondary"
                label="Recarregar"
                onClick={() => window.location.reload()}
              />
            }
          />
        )}
      </VStack>

      <AlertDialog
        isOpen={restoreTarget !== null}
        onOpenChange={(open) => {
          if (!open && !isRestoring) setRestoreTarget(null);
        }}
        title="Restaurar este backup?"
        description={`O estado atual será substituído pelo backup de ${
          restoreTarget ? formatDate(restoreTarget.createdAt) : ''
        } na próxima vez que o Canvas Infinity iniciar. Um backup de segurança do estado atual é criado antes.`}
        actionLabel="Agendar restauração"
        cancelLabel="Cancelar"
        isActionLoading={isRestoring}
        onAction={handleRestore}
      />

      <AlertDialog
        isOpen={isImportConfirmOpen}
        onOpenChange={(open) => {
          if (!isImporting) setImportConfirmOpen(open);
        }}
        title="Importar e substituir os quadros?"
        description="Os quadros atuais serão substituídos pelo conteúdo do arquivo escolhido. Considere criar um backup antes."
        actionLabel="Importar"
        cancelLabel="Cancelar"
        isActionLoading={isImporting}
        onAction={handleImport}
      />
    </VStack>
  );
};
