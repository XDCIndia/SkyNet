import { ShieldCheck, ShieldAlert, ShieldQuestion } from 'lucide-react';

interface SecurityFindingsProps {
  monitored: boolean;
  securityScore?: number;
  issues?: string[];
}

export default function SecurityFindings({ monitored, securityScore, issues = [] }: SecurityFindingsProps) {
  if (!monitored) {
    return (
      <div className="flex items-start gap-3 p-4 rounded-xl bg-white/5 border border-white/10">
        <ShieldQuestion className="w-5 h-5 text-[var(--text-secondary)] mt-0.5 shrink-0" />
        <div>
          <p className="text-sm text-[var(--text-primary)] font-medium">Not monitored by SkyNet</p>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            Security posture is unknown. Register this validator&apos;s node with SkyNet to enable
            port scanning, RPC exposure checks, and a public security score.
          </p>
        </div>
      </div>
    );
  }

  const score = securityScore ?? 0;
  const secure = score >= 80 && issues.length === 0;

  return (
    <div className="space-y-3">
      <div
        className={`flex items-start gap-3 p-4 rounded-xl border ${
          secure
            ? 'bg-emerald-500/5 border-emerald-500/20'
            : 'bg-amber-500/5 border-amber-500/20'
        }`}
      >
        {secure ? (
          <ShieldCheck className="w-5 h-5 text-emerald-400 mt-0.5 shrink-0" />
        ) : (
          <ShieldAlert className="w-5 h-5 text-amber-400 mt-0.5 shrink-0" />
        )}
        <div>
          <p className="text-sm text-[var(--text-primary)] font-medium">
            {secure ? 'No exposure detected' : `${issues.length} security finding${issues.length === 1 ? '' : 's'}`}
          </p>
          <p className="text-xs text-[var(--text-secondary)] mt-1">
            Node security score: {score}/100
          </p>
        </div>
      </div>

      {issues.length > 0 && (
        <ul className="space-y-2">
          {issues.map((issue, i) => (
            <li
              key={i}
              className="flex items-center gap-2 text-sm text-[var(--text-secondary)] px-3 py-2 rounded-xl bg-white/5"
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0" />
              {issue}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
