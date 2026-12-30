import { CHECKLIST_LABEL, RULE_TITLE, type LintResult } from '@/lib/lint';

/** The linter's result in plain words (used on the editor and the asset page). */
export function Findings({ lint }: { lint: LintResult }) {
  const fails = lint.findings.filter((f) => f.severity === 'fail');
  const warns = lint.findings.filter((f) => f.severity === 'warn');
  return (
    <div className="space-y-3">
      <p className={`font-semibold ${lint.pass ? '' : 'text-ember-deep'}`} role="status">
        {lint.pass
          ? `Passed all ${lint.rules_run.length} checks.`
          : `${fails.length} problem${fails.length === 1 ? '' : 's'} to fix before this can be approved.`}
      </p>
      {fails.length > 0 ? (
        <ul className="space-y-3">
          {fails.map((f, i) => (
            <li key={`f${i}`} className="rounded-lg border border-ember-deep/40 bg-white p-3">
              <span className="font-semibold">{f.rule} · {RULE_TITLE[f.rule] ?? f.rule}.</span> {f.message}
              {f.excerpt ? <span className="mt-1 block break-words text-base text-ink-soft">“{f.excerpt}”</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {warns.length > 0 ? (
        <ul className="space-y-2">
          {warns.map((f, i) => (
            <li key={`w${i}`} className="text-base">
              <span className="font-semibold">Note ({f.rule}):</span> {f.message}
              {f.excerpt ? <span className="block break-words text-ink-soft">“{f.excerpt}”</span> : null}
            </li>
          ))}
        </ul>
      ) : null}
      {lint.carriers.length > 0 ? (
        <p className="text-base">Insurance companies named: {lint.carriers.join(', ')}. Approval also needs the carrier&apos;s approval ID (G4).</p>
      ) : null}
      <details className="text-base">
        <summary className="min-h-12 cursor-pointer">Checklist as recorded</summary>
        <ul className="mt-2 space-y-1">
          {Object.entries(lint.checklist).map(([k, v]) => (
            <li key={k}>{v ? '✓' : '✗'} {CHECKLIST_LABEL[k] ?? k}</li>
          ))}
        </ul>
        <p className="mt-2 text-ink-soft">Linter {lint.version} · disclaimer matched: {lint.disclaimer ?? 'none'}</p>
      </details>
    </div>
  );
}
