'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  Download,
  FlaskConical,
  Gift,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Save,
  Trash2,
} from 'lucide-react';
import { toast } from 'sonner';
import {
  benefitDefinitionWriteListSchema,
  type BenefitConfiguration,
  type BenefitDefinition,
  type BenefitRunRecord,
} from '@grabit/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { Textarea } from '@/components/ui/textarea';
import {
  useAdminBenefitConfiguration,
  useAdminBenefitOperationState,
  useAdminBenefitConfigurationChanges,
  useAdminBenefitExport,
  useAdminBenefitRuns,
  useRollbackAdminBenefitRun,
  useRunAdminBenefitLive,
  useRunAdminBenefitTest,
  useSaveAdminBenefitConfiguration,
} from '@/hooks/use-admin-benefits';
import {
  useAdminPerformanceDetail,
  useAdminPerformances,
} from '@/hooks/use-admin';
import { cn } from '@/lib/cn';
import { useAdminEventContext } from './admin-event-context';

const UNSELECTED_SELECT_VALUE = '__unselected__';

type BenefitDraftKind = 'included' | 'limited';

interface BenefitDraft {
  localId: string;
  kind: BenefitDraftKind;
  identity: string;
  nameKo: string;
  descriptionKo: string;
  localizedCopy: Pick<BenefitDefinition['displayCopy'], 'en' | 'th' | 'zh-CN'>;
  eligibleTierNames: string;
  quantity: string;
  selectionPriority: string;
  mutuallyExclusiveWith: string;
}

export function AdminBenefitManager({ className }: { className?: string }) {
  const [performanceSearch, setPerformanceSearch] = useState('');
  const [debouncedPerformanceSearch, setDebouncedPerformanceSearch] = useState('');
  const context = useAdminEventContext();
  const [localPerformanceId, setLocalPerformanceId] = useState('');
  const [localShowtimeId, setLocalShowtimeId] = useState('');
  const performanceId = context?.performanceId ?? localPerformanceId;
  const showtimeId = context?.showtimeId ?? localShowtimeId;
  const setPerformanceId = context?.selectPerformance ?? setLocalPerformanceId;
  const setShowtimeId = context?.selectShowtime ?? setLocalShowtimeId;
  const normalizedShowtimeId = showtimeId;
  const {
    data: performanceList,
    isLoading: isPerformanceListLoading,
    isError: isPerformanceListError,
  } = useAdminPerformances({
    page: 1,
    limit: 200,
    search: debouncedPerformanceSearch || undefined,
  });
  const {
    data: selectedPerformance,
    isLoading: isPerformanceDetailLoading,
    isError: isPerformanceDetailError,
  } = useAdminPerformanceDetail(performanceId);
  const configurationQuery = useAdminBenefitConfiguration(normalizedShowtimeId);
  const operationState = useAdminBenefitOperationState(normalizedShowtimeId);
  const changesQuery = useAdminBenefitConfigurationChanges(normalizedShowtimeId);
  const runsQuery = useAdminBenefitRuns(normalizedShowtimeId);
  const rollbackRun = useRollbackAdminBenefitRun();
  const exportMutation = useAdminBenefitExport();

  const [rollbackTarget, setRollbackTarget] = useState<BenefitRunRecord | null>(null);
  const [rollbackReason, setRollbackReason] = useState('');

  useEffect(() => {
    if (performanceSearch === debouncedPerformanceSearch) {
      return;
    }

    const timer = setTimeout(() => {
      setDebouncedPerformanceSearch(performanceSearch);
    }, 300);
    return () => clearTimeout(timer);
  }, [performanceSearch, debouncedPerformanceSearch]);

  const canUseShowtime = normalizedShowtimeId.length > 0;
  const configuration =
    configurationQuery.data?.showtimeId === normalizedShowtimeId
      ? configurationQuery.data
      : null;
  const runs = useMemo(() => (runsQuery.data?.runs ?? []).filter((run) => run.showtimeId === normalizedShowtimeId), [runsQuery.data?.runs, normalizedShowtimeId]);
  const changes = useMemo(() => changesQuery.data ?? [], [changesQuery.data]);
  const draftSeedKey = !canUseShowtime
    ? 'empty-showtime'
    : configurationQuery.isSuccess
      ? configuration
        ? `${configuration.id}:${configuration.updatedAt}`
        : `empty:${normalizedShowtimeId}`
      : `loading:${normalizedShowtimeId}`;
  const canApplyChanges = canUseShowtime && operationState.isSuccess && !operationState.data?.resultLockedAt
    && configurationQuery.isSuccess && !configurationQuery.isPlaceholderData;

  const summary = useMemo(
    () => {
      const benefits = configuration?.benefits ?? [];
      return {
        included: benefits.filter((benefit) => benefit.kind === 'included').length,
        limited: benefits.filter((benefit) => benefit.kind === 'limited').length,
        liveRuns: runs.filter((run) => run.mode === 'live').length,
        testRuns: runs.filter((run) => run.mode === 'test').length,
      };
    },
    [configuration?.benefits, runs],
  );
  const performanceItems = performanceList?.data ?? [];
  const performanceOptions = [
    {
      value: UNSELECTED_SELECT_VALUE,
      label: isPerformanceListError
        ? '공연 옵션 로드 실패'
        : isPerformanceListLoading
          ? '공연 불러오는 중'
          : performanceItems.length === 0 && debouncedPerformanceSearch
            ? '검색 결과 없음'
            : '공연 선택',
    },
    ...performanceItems.map((performance) => ({
      value: performance.id,
      label: performance.title,
    })),
  ];
  const showtimeOptions = [
    {
      value: UNSELECTED_SELECT_VALUE,
      label: performanceId
        ? isPerformanceDetailError
          ? '회차 옵션 로드 실패'
          : isPerformanceDetailLoading
            ? '회차 불러오는 중'
            : selectedPerformance?.showtimes.length === 0
              ? '등록된 회차 없음'
              : '회차 선택'
        : '공연을 먼저 선택',
    },
    ...(selectedPerformance?.showtimes ?? []).map((showtime) => ({
      value: showtime.id,
      label: formatDateTime(showtime.dateTime),
    })),
  ];
  const selectedShowtime = selectedPerformance?.showtimes.find(
    (showtime) => showtime.id === normalizedShowtimeId,
  );
  const showtimeLabel = selectedShowtime
    ? `${selectedPerformance?.title ?? ''} · ${formatDateTime(selectedShowtime.dateTime)}`
    : normalizedShowtimeId;
  const isShowtimeSelectDisabled =
    !performanceId ||
    isPerformanceDetailLoading ||
    isPerformanceDetailError ||
    (selectedPerformance?.showtimes.length ?? 0) === 0;

  function handleRollback() {
    if (!rollbackTarget || rollbackReason.trim().length === 0 || !canApplyChanges) {
      return;
    }

    void rollbackRun
      .mutateAsync({
        showtimeId: normalizedShowtimeId,
        sourceRunId: rollbackTarget.id,
        reason: rollbackReason,
      })
      .then(() => {
        toast.success('선택한 실제 실행 기록으로 혜택을 되돌렸습니다.');
        setRollbackTarget(null);
        setRollbackReason('');
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : '혜택 rollback에 실패했습니다.');
      });
  }

  function handleExport(path: `/${string}`, fallbackFilename: string) {
    void exportMutation
      .mutateAsync({ path, fallbackFilename })
      .then((result) => {
        toast.success(`${result.filename} 다운로드를 시작했습니다.`);
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : 'CSV 다운로드에 실패했습니다.');
      });
  }

  if (context && !normalizedShowtimeId) return <section className="flex flex-col gap-4"><h1>특전 관리</h1><p className="text-sm text-gray-600">기본 포함 특전과 한정 특전을 설정하고, 배정 결과와 현장 지급 내역을 확인합니다.</p><div className="admin-panel"><h2 className="font-semibold">먼저 공연과 회차를 선택하세요</h2><p className="mt-2 text-sm text-gray-600">특전은 회차별로 관리합니다. 상단에서 회차를 선택하면 설정과 실행 기록이 나타납니다.</p></div></section>;

  return (
    <section className={cn('space-y-6', className)} aria-labelledby="admin-benefits-title">
      <div>
        <h1
          id="admin-benefits-title"
          className="text-display font-semibold leading-[1.2]"
        >
          특전 관리
        </h1>
        <p className="mt-2 text-sm text-gray-600">
          회차별 기본 포함 특전과 한정 특전을 설정합니다. 모의 배정으로 확인한 뒤 실제 티켓에 반영하세요.
        </p>
      </div>

      <section className="rounded-lg bg-white p-4 shadow-sm">
        <div className={cn("grid gap-3", !context && "xl:grid-cols-[minmax(180px,0.8fr)_minmax(0,1fr)_minmax(0,1fr)_auto] xl:items-end")}>
          {!context && <><label className="space-y-1.5 text-sm font-semibold text-gray-700">
            <span>공연 검색</span>
            <Input
              type="search"
              value={performanceSearch}
              onChange={(event) => {
                setPerformanceSearch(event.target.value);
                setPerformanceId('');
                if (!context) setShowtimeId('');
              }}
              placeholder="공연명 검색"
            />
          </label>
          <SelectField
            id="admin-benefits-performance"
            label="공연"
            value={performanceId || UNSELECTED_SELECT_VALUE}
            options={performanceOptions}
            disabled={isPerformanceListLoading || isPerformanceListError}
            onValueChange={(value) => {
              setPerformanceId(value === UNSELECTED_SELECT_VALUE ? '' : value);
              if (!context) setShowtimeId('');
            }}
          />
          <SelectField
            id="admin-benefits-showtime"
            label="회차"
            value={showtimeId || UNSELECTED_SELECT_VALUE}
            options={showtimeOptions}
            disabled={isShowtimeSelectDisabled}
            onValueChange={(value) => {
              setShowtimeId(value === UNSELECTED_SELECT_VALUE ? '' : value);
            }}
          />
          </>}<div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="outline"
              disabled={!canUseShowtime || exportMutation.isPending}
              onClick={() =>
                handleExport(
                  `/api/v1/admin/benefits/showtimes/${normalizedShowtimeId}/configuration/export`,
                  `benefit-configuration-${normalizedShowtimeId}.csv`,
                )
              }
            >
              <Download className="h-4 w-4" />
              특전 설정 내려받기
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={!canUseShowtime || exportMutation.isPending}
              onClick={() =>
                handleExport(
                  `/api/v1/admin/benefits/showtimes/${normalizedShowtimeId}/entitlements/export`,
                  `benefit-entitlements-${normalizedShowtimeId}.csv`,
                )
              }
            >
              <Download className="h-4 w-4" />
              지급 대상 내려받기
            </Button>
          </div>
        </div>

        <div className="mt-4 grid gap-3 md:grid-cols-4">
          <SummaryPill label="설정 버전" value={configuration?.version ?? '-'} />
          <SummaryPill label="포함 특전" value={!canUseShowtime ? '회차 미선택' : configurationQuery.isError ? '조회 실패' : configurationQuery.isLoading ? '조회 중' : summary.included} />
          <SummaryPill label="한정 특전" value={!canUseShowtime ? '회차 미선택' : configurationQuery.isError ? '조회 실패' : configurationQuery.isLoading ? '조회 중' : summary.limited} />
          <SummaryPill label="실제 반영 / 테스트" value={!canUseShowtime ? '회차 미선택' : runsQuery.isError ? '조회 실패' : runsQuery.isLoading || runsQuery.isPlaceholderData ? '조회 중' : `${summary.liveRuns} / ${summary.testRuns}`} />
        </div>
      </section>

      {canUseShowtime && <section className="rounded-lg border border-gray-200 bg-slate-50 p-4 text-sm" aria-label="특전 결과 고정과 지급 기록">
        {operationState.isError ? <p role="alert">결과 고정 상태를 조회하지 못했습니다. 변경은 잠시 중단됩니다. <button className="underline" onClick={() => void operationState.refetch()}>다시 조회</button></p>
          : operationState.isPending ? <p role="status">결과 고정·지급 기록 조회 중</p> : <>
            <h2 className="font-semibold">{operationState.data?.resultLockedAt ? `결과 고정 · ${formatDateTime(operationState.data.resultLockedAt)}` : '결과 미고정 · 현장 지급 시도 전 변경 가능'}</h2>
            <p className="mt-2 text-gray-600">현장 지급 시도가 기록되면 설정 변경·실제 배정·이전 결과 복원을 제한합니다. 지급 완료 {operationState.data?.redeemedCount ?? 0}건</p>
            <ul className="mt-3 space-y-2">{operationState.data?.history.length ? operationState.data.history.map((entry) => <li key={entry.id}>{entry.seatKey} · {entry.benefitName} · {entry.result === 'corrected' ? '사용 정정 · 미지급 확인' : entry.result === 'redeemed' ? '지급 완료' : entry.result === 'duplicate' ? '중복 요청' : '지급 거절'} · {formatDateTime(entry.createdAt)}</li>) : <li className="text-gray-500">현장 지급 시도 기록이 없습니다.</li>}</ul>
          </>}
      </section>}

      <BenefitConfigurationWorkspace
        key={draftSeedKey}
        normalizedShowtimeId={normalizedShowtimeId}
        showtimeLabel={showtimeLabel}
        configuration={configuration}
        isConfigurationLoading={configurationQuery.isLoading && canUseShowtime}
        canApplyChanges={canApplyChanges}
      />

      <section className="rounded-lg bg-white p-4 shadow-sm">
        <div className="flex items-center gap-2">
          <Gift className="h-5 w-5 text-[#6C3CE0]" />
          <h2 className="text-xl font-semibold leading-tight text-gray-900">
            실행 기록
          </h2>
        </div>
        <div className="mt-4 overflow-x-auto rounded-lg border border-gray-200">
          <Table>
            <TableHeader>
              <TableRow className="bg-[#F5F5F7]">
                <TableHead>모드</TableHead>
                <TableHead>부여 수</TableHead>
                <TableHead>시각</TableHead>
                <TableHead>실행 번호</TableHead>
                <TableHead>작업</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {runsQuery.isLoading && canUseShowtime &&
                Array.from({ length: 3 }).map((_, index) => (
                  <TableRow key={`benefit-run-skeleton-${index}`}>
                    <TableCell><Skeleton className="h-5 w-16" /></TableCell>
                    <TableCell><Skeleton className="h-5 w-12" /></TableCell>
                    <TableCell><Skeleton className="h-5 w-32" /></TableCell>
                    <TableCell><Skeleton className="h-5 w-44" /></TableCell>
                    <TableCell><Skeleton className="h-8 w-32" /></TableCell>
                  </TableRow>
                ))}
              {!runsQuery.isLoading && !canUseShowtime && (
                <EmptyRow colSpan={5} message="공연과 회차를 선택하면 실행 기록을 조회합니다." />
              )}
              {!runsQuery.isLoading && canUseShowtime && runs.length === 0 && (
                <EmptyRow colSpan={5} message="기록된 혜택 실행이 없습니다." />
              )}
              {runs.map((run) => (
                <TableRow key={run.id}>
                  <TableCell>
                    <Badge className={run.mode === 'live'
                      ? 'border-transparent bg-[#F0FDF4] text-[#15803D]'
                      : 'border-transparent bg-[#F3EFFF] text-[#6C3CE0]'}
                    >
                      {run.mode === 'live' ? 'LIVE' : 'TEST'}
                    </Badge>
                  </TableCell>
                  <TableCell className="font-semibold">{run.entitlementCount}</TableCell>
                  <TableCell>{formatDateTime(run.completedAt ?? run.startedAt)}</TableCell>
                  <TableCell className="max-w-[260px] truncate text-sm text-gray-600">
                    {run.id}
                  </TableCell>
                  <TableCell>
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={exportMutation.isPending}
                        onClick={() =>
                          handleExport(
                            `/api/v1/admin/benefits/runs/${run.id}/export`,
                            `benefit-run-${run.id}.csv`,
                          )
                        }
                      >
                        <Download className="h-4 w-4" />
                        CSV
                      </Button>
                      {run.mode === 'live' && (
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={rollbackRun.isPending || !canApplyChanges}
                          onClick={() => {
                            setRollbackTarget(run);
                            setRollbackReason('');
                          }}
                        >
                          <RotateCcw className="h-4 w-4" />
                          되돌리기
                        </Button>
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>

      <section className="rounded-lg bg-white p-4 shadow-sm">
        <h2 className="text-xl font-semibold leading-tight text-gray-900">
          설정 변경 기록
        </h2>
        <div className="mt-4 overflow-x-auto rounded-lg border border-gray-200">
          <Table>
            <TableHeader>
              <TableRow className="bg-[#F5F5F7]">
                <TableHead>작업</TableHead>
                <TableHead>사유</TableHead>
                <TableHead>작업자</TableHead>
                <TableHead>시각</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {changesQuery.isLoading && canUseShowtime &&
                Array.from({ length: 2 }).map((_, index) => (
                  <TableRow key={`benefit-change-skeleton-${index}`}>
                    <TableCell><Skeleton className="h-5 w-16" /></TableCell>
                    <TableCell><Skeleton className="h-5 w-48" /></TableCell>
                    <TableCell><Skeleton className="h-5 w-32" /></TableCell>
                    <TableCell><Skeleton className="h-5 w-32" /></TableCell>
                  </TableRow>
                ))}
              {!changesQuery.isLoading && !canUseShowtime && (
                <EmptyRow colSpan={4} message="공연과 회차를 선택하면 변경 기록을 조회합니다." />
              )}
              {!changesQuery.isLoading && canUseShowtime && changes.length === 0 && (
                <EmptyRow colSpan={4} message="기록된 설정 변경이 없습니다." />
              )}
              {changes.map((change) => (
                <TableRow key={change.id}>
                  <TableCell>{change.action}</TableCell>
                  <TableCell className="max-w-[360px] break-words">
                    {change.reason ?? '-'}
                  </TableCell>
                  <TableCell className="max-w-[220px] truncate text-sm text-gray-600">
                    {change.actorUserId}
                  </TableCell>
                  <TableCell>{formatDateTime(change.changedAt)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      </section>

      <Dialog
        open={Boolean(rollbackTarget)}
        onOpenChange={(open) => {
          if (!open && !rollbackRun.isPending) {
            setRollbackTarget(null);
            setRollbackReason('');
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>혜택 설정 되돌리기</DialogTitle>
            <DialogDescription>
              선택한 live run 기준으로 현재 한정 혜택 부여 상태를 다시 적용합니다.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="rounded-lg bg-[#F5F5F7] p-3 text-sm">
              <p className="font-semibold text-gray-900">{rollbackTarget?.id}</p>
              <p className="mt-1 text-gray-600">
                {rollbackTarget ? formatDateTime(rollbackTarget.completedAt ?? rollbackTarget.startedAt) : '-'}
              </p>
            </div>
            <label className="space-y-1.5 text-sm font-semibold text-gray-700">
              <span>Rollback 사유</span>
              <Textarea
                value={rollbackReason}
                onChange={(event) => setRollbackReason(event.target.value)}
                placeholder="예: 직전 실행 결과로 복구"
              />
            </label>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={rollbackRun.isPending}
              onClick={() => {
                setRollbackTarget(null);
                setRollbackReason('');
              }}
            >
              취소
            </Button>
            <Button
              type="button"
              disabled={rollbackReason.trim().length === 0 || rollbackRun.isPending || !canApplyChanges}
              onClick={handleRollback}
            >
              {rollbackRun.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <RotateCcw className="h-4 w-4" />
              )}
              되돌리기
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </section>
  );
}

const SAVED_CONFIGURATION_NOT_RUNNABLE_MESSAGE =
  '저장된 설정에 더 이상 허용되지 않는 배타 규칙이 있습니다. 설정을 다시 저장한 뒤 실행하세요.';

function BenefitConfigurationWorkspace({
  normalizedShowtimeId,
  showtimeLabel,
  configuration,
  isConfigurationLoading,
  canApplyChanges,
}: {
  normalizedShowtimeId: string;
  showtimeLabel: string;
  configuration: BenefitConfiguration | null;
  isConfigurationLoading: boolean;
  canApplyChanges: boolean;
}) {
  const saveConfiguration = useSaveAdminBenefitConfiguration();
  const runTest = useRunAdminBenefitTest();
  const runLive = useRunAdminBenefitLive();
  const [drafts, setDrafts] = useState<BenefitDraft[]>(() =>
    configuration
      ? draftsFromConfiguration(configuration)
      : [createBenefitDraft('included'), createBenefitDraft('limited')],
  );
  const [saveReason, setSaveReason] = useState('');
  const [testSeedRef, setTestSeedRef] = useState('');
  const [liveReason, setLiveReason] = useState('');
  const [isLiveConfirmOpen, setIsLiveConfirmOpen] = useState(false);

  const canUseShowtime = normalizedShowtimeId.length > 0;
  const isMutating =
    saveConfiguration.isPending ||
    runTest.isPending ||
    runLive.isPending;
  // Live runs always use the saved configuration. Block them while the editor
  // shows values that differ from it so the operator never confirms one thing
  // and applies another.
  const hasUnsavedChanges = useMemo(() => {
    if (!configuration) {
      return false;
    }
    const built = buildBenefitDefinitions(drafts);
    return !built.ok
      || canonicalBenefits(built.benefits) !== canonicalBenefits(configuration.benefits);
  }, [configuration, drafts]);
  // Unsaved-change detection drops exclusion rules the editor cannot express, so a
  // saved configuration with a legacy rule the runner now refuses (an exclusion on or
  // against an included benefit) looks unchanged. Check the saved copy itself.
  const savedConfigurationRunnable = useMemo(
    () => !configuration || benefitDefinitionWriteListSchema.safeParse(configuration.benefits).success,
    [configuration],
  );
  const canRunLive =
    canApplyChanges &&
    Boolean(configuration?.id) &&
    savedConfigurationRunnable &&
    !hasUnsavedChanges &&
    liveReason.trim().length > 0 &&
    !isMutating;
  const savedLimitedBenefits = (configuration?.benefits ?? []).filter(
    (benefit): benefit is Extract<BenefitDefinition, { kind: 'limited' }> => benefit.kind === 'limited',
  );
  const benefitNameByIdentity = new Map(
    (configuration?.benefits ?? []).map((benefit) => [benefit.identity, benefit.displayCopy.ko.name]),
  );

  function updateDraft(localId: string, patch: Partial<BenefitDraft>) {
    setDrafts((current) =>
      current.map((draft) =>
        draft.localId === localId ? { ...draft, ...patch } : draft,
      ),
    );
  }

  function addDraft(kind: BenefitDraftKind) {
    setDrafts((current) => [...current, createBenefitDraft(kind)]);
  }

  function removeDraft(localId: string) {
    setDrafts((current) => {
      if (current.length === 1) {
        return current;
      }
      return current.filter((draft) => draft.localId !== localId);
    });
  }

  function buildDefinitionsOrNotify(): BenefitDefinition[] | null {
    const result = buildBenefitDefinitions(drafts);
    if (result.ok) {
      return result.benefits;
    }
    toast.error(result.message);
    return null;
  }

  function handleSave() {
    if (!canUseShowtime) {
      toast.error('공연과 회차를 선택하세요.');
      return;
    }

    const benefits = buildDefinitionsOrNotify();
    if (!benefits) {
      return;
    }

    void saveConfiguration
      .mutateAsync({
        showtimeId: normalizedShowtimeId,
        benefits,
        reason: saveReason,
      })
      .then(() => {
        toast.success('혜택 설정을 저장했습니다.');
        setSaveReason('');
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : '혜택 설정 저장에 실패했습니다.');
      });
  }

  function handleRunTest() {
    if (!canUseShowtime) {
      toast.error('공연과 회차를 선택하세요.');
      return;
    }

    const benefits = buildDefinitionsOrNotify();
    if (!benefits) {
      return;
    }

    void runTest
      .mutateAsync({
        showtimeId: normalizedShowtimeId,
        configurationId: configuration?.id ?? null,
        operatorProvidedSeedRef: testSeedRef,
        configurationSnapshot: {
          active: false,
          sourceConfigurationId: configuration?.id ?? null,
          capturedAt: new Date().toISOString(),
          benefits,
        },
      })
      .then(() => {
        toast.success('테스트 혜택 실행 결과를 기록했습니다.');
        setTestSeedRef('');
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : '테스트 실행에 실패했습니다.');
      });
  }

  function handleRequestLiveRun() {
    if (!configuration?.id) {
      toast.error('실제 실행 전 혜택 설정을 저장하세요.');
      return;
    }
    if (!savedConfigurationRunnable) {
      toast.error(SAVED_CONFIGURATION_NOT_RUNNABLE_MESSAGE);
      return;
    }
    if (hasUnsavedChanges) {
      toast.error('저장되지 않은 변경이 있습니다. 먼저 설정을 저장하세요.');
      return;
    }
    if (liveReason.trim().length === 0) {
      toast.error('실제 실행 사유를 입력하세요.');
      return;
    }

    setIsLiveConfirmOpen(true);
  }

  function handleRunLive() {
    if (!configuration?.id || !canRunLive) {
      return;
    }

    void runLive
      .mutateAsync({
        showtimeId: normalizedShowtimeId,
        configurationId: configuration.id,
        reason: liveReason,
      })
      .then(() => {
        toast.success('실제 혜택을 티켓에 적용했습니다.');
        setLiveReason('');
        setIsLiveConfirmOpen(false);
      })
      .catch((error: unknown) => {
        toast.error(error instanceof Error ? error.message : '실제 실행에 실패했습니다.');
      });
  }

  return (
    <>
      <section className="rounded-lg bg-white p-4 shadow-sm">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
          <div>
            <h2 className="text-xl font-semibold leading-tight text-gray-900">
              혜택 설정
            </h2>
            <p className="mt-1 text-sm text-gray-600">
              기본 포함 특전은 모든 대상 티켓에 적용되고, 한정 혜택은 실행 기록 기준으로 부여됩니다.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" onClick={() => addDraft('included')}>
              <Plus className="h-4 w-4" />
              기본 포함 특전 추가
            </Button>
            <Button type="button" variant="outline" onClick={() => addDraft('limited')}>
              <Plus className="h-4 w-4" />
              한정 추가
            </Button>
          </div>
        </div>

        {isConfigurationLoading ? (
          <div className="mt-4 space-y-3">
            <Skeleton className="h-32 w-full" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : (
          <div className="mt-4 space-y-3">
            {drafts.map((draft, index) => (
              <BenefitDraftEditor
                key={draft.localId}
                draft={draft}
                siblings={drafts}
                index={index}
                canRemove={drafts.length > 1}
                onChange={(patch) => updateDraft(draft.localId, patch)}
                onRemove={() => removeDraft(draft.localId)}
              />
            ))}
          </div>
        )}

        <div className="mt-4 grid gap-3 lg:grid-cols-2">
          <label className="space-y-1.5 text-sm font-semibold text-gray-700">
            <span>설정 저장 사유</span>
            <Textarea
              value={saveReason}
              onChange={(event) => setSaveReason(event.target.value)}
              placeholder="예: VIP/R/S 혜택 운영안 확정"
            />
          </label>
          <div className="flex items-end">
            <Button
              type="button"
              className="h-12 w-full"
              disabled={!canApplyChanges || saveConfiguration.isPending}
              onClick={handleSave}
            >
              {saveConfiguration.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Save className="h-4 w-4" />
              )}
              설정 저장
            </Button>
          </div>
        </div>
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <div className="rounded-lg bg-white p-4 shadow-sm">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#F3EFFF] text-[#6C3CE0]">
              <FlaskConical className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-xl font-semibold leading-tight text-gray-900">
                테스트 실행
              </h2>
              <p className="mt-1 text-sm text-gray-600">
                현재 입력값으로 결과를 기록하고 실제 티켓에는 붙이지 않습니다.
              </p>
            </div>
          </div>
          <label className="mt-4 block space-y-1.5 text-sm font-semibold text-gray-700">
            <span>반복 테스트 번호 (선택)</span>
            <Input
              value={testSeedRef}
              onChange={(event) => setTestSeedRef(event.target.value)}
              placeholder="선택 입력"
            />
          </label>
          <Button
            type="button"
            className="mt-4 h-12 w-full"
            disabled={!canUseShowtime || runTest.isPending}
            onClick={handleRunTest}
          >
            {runTest.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <FlaskConical className="h-4 w-4" />
            )}
            테스트 실행
          </Button>
        </div>

        <div className="rounded-lg bg-white p-4 shadow-sm">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-[#F0FDF4] text-[#15803D]">
              <Play className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-xl font-semibold leading-tight text-gray-900">
                실제 적용
              </h2>
              <p className="mt-1 text-sm text-gray-600">
                저장된 설정으로 한정 혜택을 티켓에 확정 적용합니다.
              </p>
            </div>
          </div>
          <label className="mt-4 block space-y-1.5 text-sm font-semibold text-gray-700">
            <span>실제 적용 사유</span>
            <Textarea
              value={liveReason}
              onChange={(event) => setLiveReason(event.target.value)}
              placeholder="예: 판매 종료 전 1차 혜택 확정"
            />
          </label>
          {hasUnsavedChanges && (
            <p role="status" className="mt-3 rounded-lg bg-[#FFF7ED] p-3 text-sm text-[#9A3412]">
              저장되지 않은 변경이 있습니다. 먼저 설정을 저장하세요. 실제 적용은 저장된 설정으로만 실행됩니다.
            </p>
          )}
          {!savedConfigurationRunnable && (
            <p role="alert" className="mt-3 rounded-lg bg-[#FFF7ED] p-3 text-sm text-[#9A3412]">
              {SAVED_CONFIGURATION_NOT_RUNNABLE_MESSAGE}
            </p>
          )}
          <Button
            type="button"
            className="mt-4 h-12 w-full bg-[#15803D] hover:bg-[#166534]"
            disabled={!canRunLive}
            onClick={handleRequestLiveRun}
          >
            {runLive.isPending ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Play className="h-4 w-4" />
            )}
            실제 적용
          </Button>
        </div>
      </section>

      <Dialog
        open={isLiveConfirmOpen}
        onOpenChange={(open) => {
          if (!open && !runLive.isPending) {
            setIsLiveConfirmOpen(false);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>저장된 설정으로 실제 적용</DialogTitle>
            <DialogDescription>
              아래 저장본으로 한정 특전을 티켓에 확정 배정합니다. 기존 한정 특전 배정은 이번 결과로 교체됩니다.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-sm">
            <div className="rounded-lg bg-[#F5F5F7] p-3">
              <p className="font-semibold text-gray-900">{showtimeLabel}</p>
              <p className="mt-1 text-gray-600">저장된 설정 v{configuration?.version ?? '-'}</p>
            </div>
            {savedLimitedBenefits.length > 0 ? (
              <ul aria-label="적용할 한정 특전" className="space-y-2">
                {savedLimitedBenefits.map((benefit) => (
                  <li key={benefit.identity} className="rounded-lg border border-gray-200 p-3">
                    <p className="font-semibold text-gray-900">{benefit.displayCopy.ko.name}</p>
                    <p className="mt-1 text-gray-600">
                      수량 {benefit.quantity} · 대상 {benefit.eligibleTierNames.join(', ')} · 우선순위 {benefit.selectionPriority}
                    </p>
                    {benefit.mutuallyExclusiveWith.length > 0 && (
                      <p className="mt-1 text-gray-600">
                        함께 배정하지 않음: {benefit.mutuallyExclusiveWith
                          .map((identity) => benefitNameByIdentity.get(identity) ?? identity)
                          .join(', ')}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p role="alert" className="rounded-lg bg-[#FFF7ED] p-3 text-[#9A3412]">
                저장된 한정 특전이 없습니다. 실행하면 기존 한정 특전 배정이 모두 비활성화됩니다.
              </p>
            )}
            <p className="text-gray-600">사유: {liveReason.trim()}</p>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={runLive.isPending}
              onClick={() => setIsLiveConfirmOpen(false)}
            >
              취소
            </Button>
            <Button
              type="button"
              className="bg-[#15803D] hover:bg-[#166534]"
              disabled={!canRunLive}
              onClick={handleRunLive}
            >
              {runLive.isPending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-4 w-4" />
              )}
              실제 적용 확정
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

function BenefitDraftEditor({
  draft,
  siblings,
  index,
  canRemove,
  onChange,
  onRemove,
}: {
  draft: BenefitDraft;
  siblings: BenefitDraft[];
  index: number;
  canRemove: boolean;
  onChange: (patch: Partial<BenefitDraft>) => void;
  onRemove: () => void;
}) {
  return (
    <div
      data-testid={`benefit-draft-${index}`}
      className="rounded-lg border border-gray-200 bg-[#FDFDFE] p-3"
    >
      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex flex-wrap items-center gap-2">
          <Badge className={draft.kind === 'included'
            ? 'border-transparent bg-[#F3EFFF] text-[#6C3CE0]'
            : 'border-transparent bg-[#F0FDF4] text-[#15803D]'}
          >
            {draft.kind === 'included' ? '기본 포함' : '한정'}
          </Badge>
          <select
            aria-label={`혜택 종류 ${index + 1}`}
            className="h-9 rounded-md border bg-white px-3 text-sm font-semibold"
            value={draft.kind}
            onChange={(event) =>
              onChange({
                kind: event.target.value as BenefitDraftKind,
                quantity:
                  event.target.value === 'limited' ? draft.quantity || '1' : '',
                selectionPriority:
                  event.target.value === 'limited'
                    ? draft.selectionPriority || '1'
                    : '',
                // Exclusion applies only between limited benefits.
                mutuallyExclusiveWith:
                  event.target.value === 'limited' ? draft.mutuallyExclusiveWith : '',
              })
            }
          >
            <option value="included">기본 포함</option>
            <option value="limited">한정</option>
          </select>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          disabled={!canRemove}
          onClick={onRemove}
        >
          <Trash2 className="h-4 w-4" />
          삭제
        </Button>
      </div>

      <div className="mt-3 grid gap-3 md:grid-cols-2">
        <p className="text-sm text-gray-500">특전 식별자는 자동으로 생성되며, 이름을 수정해도 기존 권리와 연결을 유지합니다.</p>
        <label className="space-y-1.5 text-sm font-semibold text-gray-700">
          <span>대상 등급</span>
          <Input
            value={draft.eligibleTierNames}
            onChange={(event) => onChange({ eligibleTierNames: event.target.value })}
            placeholder="SVIP, VIP"
          />
        </label>
        <label className="space-y-1.5 text-sm font-semibold text-gray-700">
          <span>혜택명</span>
          <Input
            value={draft.nameKo}
            onChange={(event) => onChange({ nameKo: event.target.value })}
            placeholder="6:1 이벤트 참여권"
          />
        </label>
        <label className="space-y-1.5 text-sm font-semibold text-gray-700 md:col-span-2">
          <span>혜택 설명</span>
          <Textarea
            value={draft.descriptionKo}
            onChange={(event) => onChange({ descriptionKo: event.target.value })}
            placeholder="현장 스캐너에서 사용 처리하는 혜택입니다."
          />
        </label>
        <details className="rounded-lg border border-gray-200 p-3 md:col-span-2">
          <summary className="cursor-pointer text-sm font-semibold">다국어 안내 · 영어 / 태국어 / 중국어</summary>
          <p className="mt-2 text-xs text-gray-500">각 언어의 안내를 입력하세요. 한국어를 수정해도 저장된 번역을 덮어쓰지 않습니다.</p>
          {(['en', 'th', 'zh-CN'] as const).map((locale) => <div className="mt-3 grid gap-2 sm:grid-cols-2" key={locale}>
            <label className="text-sm">{locale} 특전명<Input value={draft.localizedCopy[locale].name}
              onChange={(event) => onChange({ localizedCopy: { ...draft.localizedCopy, [locale]: { ...draft.localizedCopy[locale], name: event.target.value } } })} /></label>
            <label className="text-sm">{locale} 설명<Textarea value={draft.localizedCopy[locale].description}
              onChange={(event) => onChange({ localizedCopy: { ...draft.localizedCopy, [locale]: { ...draft.localizedCopy[locale], description: event.target.value } } })} /></label>
          </div>)}
        </details>
        {draft.kind === 'limited' && (
          <>
            <label className="space-y-1.5 text-sm font-semibold text-gray-700">
              <span>수량</span>
              <Input
                type="number"
                min={1}
                value={draft.quantity}
                onChange={(event) => onChange({ quantity: event.target.value })}
              />
            </label>
            <label className="space-y-1.5 text-sm font-semibold text-gray-700">
              <span>선정 우선순위</span>
              <Input
                type="number"
                min={1}
                value={draft.selectionPriority}
                onChange={(event) => onChange({ selectionPriority: event.target.value })}
              />
            </label>
            <label className="space-y-1.5 text-sm font-semibold text-gray-700 md:col-span-2">
              <span>함께 배정하지 않을 한정 특전</span>
              <select multiple aria-label={`함께 배정하지 않을 특전 ${index + 1}`} className="min-h-20 w-full rounded-lg border bg-white p-2"
                value={splitCsv(draft.mutuallyExclusiveWith)}
                onChange={(event) => onChange({ mutuallyExclusiveWith: Array.from(event.target.selectedOptions).map((option) => option.value).join(', ') })}>
                {siblings.filter((item) => item.kind === 'limited' && item.identity !== draft.identity).map((item) => <option key={item.identity} value={item.identity}>{item.nameKo || '이름을 입력 중인 특전'}</option>)}
              </select>
              <span className="block text-xs font-normal text-gray-500">같은 구매자가 선택한 한정 특전을 함께 받지 않습니다. 기본 포함 특전에는 적용되지 않습니다.</span>
            </label>
          </>
        )}
      </div>
    </div>
  );
}

function SummaryPill({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="rounded-lg border border-gray-100 bg-[#F5F5F7] px-3 py-2">
      <p className="text-xs font-semibold text-gray-500">{label}</p>
      <p className="mt-1 text-lg font-semibold text-gray-900">{value}</p>
    </div>
  );
}

function SelectField({
  id,
  label,
  value,
  options,
  disabled = false,
  onValueChange,
}: {
  id: string;
  label: string;
  value: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  disabled?: boolean;
  onValueChange: (value: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <label htmlFor={id} className="text-sm font-semibold text-gray-700">
        {label}
      </label>
      <Select value={value} onValueChange={onValueChange} disabled={disabled}>
        <SelectTrigger id={id} aria-label={label} className="h-11 w-full">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((option) => (
            <SelectItem key={option.value} value={option.value}>
              {option.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function EmptyRow({ colSpan, message }: { colSpan: number; message: string }) {
  return (
    <TableRow>
      <TableCell colSpan={colSpan} className="py-8 text-center text-sm text-gray-500">
        {message}
      </TableCell>
    </TableRow>
  );
}

function createBenefitDraft(kind: BenefitDraftKind): BenefitDraft {
  const id =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `benefit-draft-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  return {
    localId: id,
    kind,
    identity: `benefit_${id}`,
    nameKo: '',
    descriptionKo: '',
    localizedCopy: { en: { name: '', description: '' }, th: { name: '', description: '' }, 'zh-CN': { name: '', description: '' } },
    eligibleTierNames: '',
    quantity: kind === 'limited' ? '1' : '',
    selectionPriority: kind === 'limited' ? '1' : '',
    mutuallyExclusiveWith: '',
  };
}

function draftsFromConfiguration(configuration: BenefitConfiguration): BenefitDraft[] {
  return configuration.benefits.map((benefit) => ({
    localId: createBenefitDraft(benefit.kind).localId,
    kind: benefit.kind,
    identity: benefit.identity,
    nameKo: benefit.displayCopy.ko.name,
    descriptionKo: benefit.displayCopy.ko.description,
    localizedCopy: { en: benefit.displayCopy.en, th: benefit.displayCopy.th, 'zh-CN': benefit.displayCopy['zh-CN'] },
    eligibleTierNames: benefit.eligibleTierNames.join(', '),
    quantity: benefit.kind === 'limited' ? String(benefit.quantity) : '',
    selectionPriority:
      benefit.kind === 'limited' ? String(benefit.selectionPriority) : '',
    mutuallyExclusiveWith: benefit.mutuallyExclusiveWith.join(', '),
  }));
}

function buildBenefitDefinitions(
  drafts: BenefitDraft[],
): { ok: true; benefits: BenefitDefinition[] } | { ok: false; message: string } {
  const benefits: BenefitDefinition[] = [];
  const limitedIdentities = new Set(
    drafts.filter((draft) => draft.kind === 'limited').map((draft) => draft.identity.trim()),
  );

  for (const [index, draft] of drafts.entries()) {
    const identity = draft.identity.trim();
    const missingLocale = (['en', 'th', 'zh-CN'] as const).find((locale) => !draft.localizedCopy[locale].name.trim() || !draft.localizedCopy[locale].description.trim());
    if (missingLocale) return { ok: false, message: `${index + 1}번째 특전의 ${missingLocale} 이름과 설명을 입력하세요.` };
    const nameKo = draft.nameKo.trim();
    const descriptionKo = draft.descriptionKo.trim();
    const eligibleTierNames = splitCsv(draft.eligibleTierNames);
    // Only limited siblings can be selected; drop stale references to included or removed drafts.
    const mutuallyExclusiveWith = draft.kind === 'limited'
      ? splitCsv(draft.mutuallyExclusiveWith).filter((reference) => limitedIdentities.has(reference))
      : [];

    if (!identity || !nameKo || !descriptionKo || eligibleTierNames.length === 0) {
      return {
        ok: false,
        message: `${index + 1}번째 특전의 이름, 설명, 대상 등급을 입력하세요.`,
      };
    }

    const base = {
      identity,
      displayCopy: {
        ...draft.localizedCopy,
        ko: { name: nameKo, description: descriptionKo },
      },
      eligibleTierNames,
      mutuallyExclusiveWith,
    };

    if (draft.kind === 'included') {
      benefits.push({
        ...base,
        kind: 'included',
      });
      continue;
    }

    const quantity = Number(draft.quantity);
    const selectionPriority = Number(draft.selectionPriority);
    if (!Number.isInteger(quantity) || quantity < 1) {
      return { ok: false, message: `${index + 1}번째 한정 혜택 수량을 확인하세요.` };
    }
    if (!Number.isInteger(selectionPriority) || selectionPriority < 1) {
      return { ok: false, message: `${index + 1}번째 한정 혜택 우선순위를 확인하세요.` };
    }

    benefits.push({
      ...base,
      kind: 'limited',
      quantity,
      selectionPriority,
    });
  }

  return { ok: true, benefits };
}

/** Order-insensitive form of what a live run would apply, for unsaved-change detection. */
function canonicalBenefits(benefits: BenefitDefinition[]): string {
  const limitedIdentities = new Set(
    benefits.filter((benefit) => benefit.kind === 'limited').map((benefit) => benefit.identity),
  );
  return JSON.stringify(
    [...benefits]
      .sort((left, right) => left.identity.localeCompare(right.identity))
      .map((benefit) => ({
        identity: benefit.identity.trim(),
        kind: benefit.kind,
        displayCopy: (['ko', 'en', 'th', 'zh-CN'] as const).map((locale) => [
          benefit.displayCopy[locale].name.trim(),
          benefit.displayCopy[locale].description.trim(),
        ]),
        eligibleTierNames: benefit.eligibleTierNames.map((tier) => tier.trim()).sort(),
        quantity: benefit.kind === 'limited' ? benefit.quantity : null,
        selectionPriority: benefit.kind === 'limited' ? benefit.selectionPriority : null,
        mutuallyExclusiveWith: benefit.kind === 'limited'
          ? benefit.mutuallyExclusiveWith.filter((identity) => limitedIdentities.has(identity)).sort()
          : [],
      })),
  );
}

function splitCsv(value: string): string[] {
  return value
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function formatDateTime(value?: string | null): string {
  if (!value) {
    return '-';
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }

  const parts = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: 'Asia/Seoul',
  }).formatToParts(date);
  const getPart = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value;
  const hour = Number(getPart('hour') ?? '0');
  const displayHour = hour % 12 || 12;
  const period = hour < 12 ? '오전' : '오후';

  return `${getPart('year')}. ${getPart('month')}. ${getPart('day')}. ${period} ${displayHour}:${getPart('minute')}`;
}
