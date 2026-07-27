import { getJobStatus } from '@/services/background-jobs';
import DashboardLayout from '@/components/DashboardLayout';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export default function AdminJobsPage() {
  const jobs = getJobStatus();

  return (
    <DashboardLayout>
      <div className="min-h-screen bg-[var(--bg-body)] p-4 md:p-6">
        <div className="max-w-6xl mx-auto">
          <div className="mb-8">
            <h1 className="text-2xl font-medium text-[var(--text-primary)] mb-2">Background Jobs</h1>
            <p className="text-[var(--text-secondary)]">
              Runtime execution state and watchdog heartbeats (#375).
            </p>
          </div>

          <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-sm text-left">
                <thead className="bg-[var(--bg-hover)] text-[var(--text-secondary)] uppercase text-xs">
                  <tr>
                    <th className="px-4 py-3 font-medium">Job</th>
                    <th className="px-4 py-3 font-medium">Enabled</th>
                    <th className="px-4 py-3 font-medium">Running</th>
                    <th className="px-4 py-3 font-medium">Last Run</th>
                    <th className="px-4 py-3 font-medium">Last Success</th>
                    <th className="px-4 py-3 font-medium">Last Failure</th>
                    <th className="px-4 py-3 font-medium">Consecutive Failures</th>
                    <th className="px-4 py-3 font-medium">Last Error</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--border-subtle)]">
                  {jobs.map((job) => (
                    <tr key={job.name} className="hover:bg-[var(--bg-hover)]/50">
                      <td className="px-4 py-3 font-medium text-[var(--text-primary)]">{job.name}</td>
                      <td className="px-4 py-3">
                        <span className={job.enabled ? 'text-[var(--success)]' : 'text-[var(--text-tertiary)]'}>
                          {job.enabled ? 'Yes' : 'No'}
                        </span>
                      </td>
                      <td className="px-4 py-3">
                        <span className={job.running ? 'text-[var(--success)]' : 'text-[var(--text-tertiary)]'}>
                          {job.running ? 'Yes' : 'No'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-[var(--text-secondary)]">
                        {job.lastRunAt ? new Date(job.lastRunAt).toLocaleString() : '—'}
                      </td>
                      <td className="px-4 py-3 text-[var(--text-secondary)]">
                        {job.lastSuccessAt ? new Date(job.lastSuccessAt).toLocaleString() : '—'}
                      </td>
                      <td className="px-4 py-3 text-[var(--critical)]">
                        {job.lastFailureAt ? new Date(job.lastFailureAt).toLocaleString() : '—'}
                      </td>
                      <td className="px-4 py-3 text-[var(--text-secondary)]">
                        {job.consecutiveFailures > 0 ? (
                          <span className={job.consecutiveFailures >= 3 ? 'text-[var(--critical)] font-medium' : ''}>
                            {job.consecutiveFailures}
                          </span>
                        ) : (
                          '0'
                        )}
                      </td>
                      <td className="px-4 py-3 text-[var(--text-secondary)] max-w-xs truncate" title={job.lastError ?? undefined}>
                        {job.lastError ?? '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
