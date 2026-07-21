export default function Loading() {
  return (
    <div className="min-h-screen bg-[var(--bg-primary)] text-[var(--text-primary)]">
      <div className="max-w-6xl mx-auto px-4 lg:px-8 py-8 space-y-6 animate-pulse">
        <div className="h-5 w-40 rounded bg-white/5" />
        <div className="card-xdc">
          <div className="flex items-center justify-between gap-6">
            <div className="flex-1 space-y-3">
              <div className="h-6 w-72 rounded bg-white/5" />
              <div className="h-3 w-96 rounded bg-white/5" />
              <div className="flex gap-2">
                <div className="h-8 w-36 rounded-lg bg-white/5" />
                <div className="h-8 w-32 rounded-lg bg-white/5" />
                <div className="h-8 w-32 rounded-lg bg-white/5" />
              </div>
            </div>
            <div className="w-44 h-28 rounded-2xl bg-white/5" />
          </div>
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="h-24 rounded-lg bg-white/5" />
          <div className="h-24 rounded-lg bg-white/5" />
          <div className="h-24 rounded-lg bg-white/5" />
          <div className="h-24 rounded-lg bg-white/5" />
        </div>
        <div className="grid md:grid-cols-2 gap-6">
          <div className="card-xdc h-44" />
          <div className="card-xdc h-44" />
        </div>
        <div className="card-xdc h-56" />
        <p className="text-center text-xs text-[var(--text-secondary)]">
          Loading on-chain economics — first load can take ~30s…
        </p>
      </div>
    </div>
  );
}
