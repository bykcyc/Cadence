import type { ReactNode } from 'react'
import { useApp } from '../state/app'
import { Card } from './ui'
import {
  ASR_MODELS,
  DIAR_ENGINES,
  asrModelInfo,
  type AsrChunking,
  type AsrModelId,
  type AsrQuant,
  type DiarEngine
} from '@shared/asr-models'

const SELECT =
  'app-no-drag w-56 rounded-lg border border-neutral-200 bg-white px-2.5 py-1.5 text-sm text-neutral-800 focus:border-accent-400 focus:outline-none dark:border-neutral-600 dark:bg-neutral-900 dark:text-neutral-100'

function Line({ label, hint, children }: { label: string; hint?: string; children: ReactNode }): ReactNode {
  return (
    <div className="flex items-center justify-between gap-4 px-5 py-3.5">
      <div className="min-w-0">
        <div className="text-sm font-medium text-neutral-800 dark:text-neutral-100">{label}</div>
        {hint && <div className="mt-0.5 text-xs text-neutral-500">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  )
}

/**
 * Experimental engines (phase 3): the speech model, how long audio is cut, int8 weights on the CPU,
 * and the speaker detection engine. Defaults are the tested engines; everything else is for the
 * evaluation on the user's own meetings and is marked as such. A change restarts the engine it
 * concerns (the next use downloads what the choice needs).
 */
export function ExperimentalEngines(): ReactNode {
  const { settings, updateSettings, t } = useApp()
  if (!settings) return null
  const model = asrModelInfo(settings.asrModel)
  const set = (patch: Parameters<typeof updateSettings>[0]): void => void updateSettings(patch)
  return (
    <div>
      <h2 className="mb-2 px-1 text-xs font-semibold uppercase tracking-wide text-neutral-400">
        {t('section.experimental')}
      </h2>
      <Card className="divide-y divide-neutral-100 dark:divide-neutral-700/50">
        <p className="px-5 py-3 text-xs leading-relaxed text-neutral-500">{t('section.experimental.desc')}</p>
        <Line label={t('field.asrModel')} hint={t('asrModel.hint')}>
          <select className={SELECT} value={model.id} onChange={(e) => set({ asrModel: e.target.value as AsrModelId })}>
            {ASR_MODELS.map((m) => (
              <option key={m.id} value={m.id}>
                {t(m.labelKey)}
              </option>
            ))}
          </select>
        </Line>
        <Line label={t('field.asrChunking')} hint={t(model.needsVad ? 'asrChunking.always' : 'asrChunking.hint')}>
          <select
            className={SELECT}
            disabled={model.needsVad}
            value={model.needsVad ? 'vad' : settings.asrChunking}
            onChange={(e) => set({ asrChunking: e.target.value as AsrChunking })}
          >
            <option value="fixed">{t('asrChunking.fixed')}</option>
            <option value="vad">{t('asrChunking.vad')}</option>
          </select>
        </Line>
        {settings.asrDevice === 'cpu' && (
          <Line label={t('field.asrQuant')} hint={t('asrQuant.hint')}>
            <select className={SELECT} value={settings.asrQuant} onChange={(e) => set({ asrQuant: e.target.value as AsrQuant })}>
              <option value="fp32">fp32</option>
              <option value="int8">int8</option>
            </select>
          </Line>
        )}
        <Line label={t('field.diarEngine')} hint={t('diarEngine.hint')}>
          <select className={SELECT} value={settings.diarEngine} onChange={(e) => set({ diarEngine: e.target.value as DiarEngine })}>
            {DIAR_ENGINES.map((d) => (
              <option key={d} value={d}>
                {t(`diarEngine.${d}`)}
              </option>
            ))}
          </select>
        </Line>
      </Card>
    </div>
  )
}
