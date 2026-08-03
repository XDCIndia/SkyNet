'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { fetchWithAdminAuth, MissingAdminTokenError } from '@/lib/admin-token';
import {
  Store, RefreshCw, AlertTriangle, Search, Puzzle, Plug, Briefcase,
  BadgeCheck, ExternalLink, PlusCircle, X, Download, Tag,
} from 'lucide-react';

type Category = 'plugin' | 'integration' | 'service';

interface Listing {
  id: string;
  slug: string;
  name: string;
  category: Category;
  tagline: string;
  description: string;
  author: string;
  homepageUrl: string | null;
  version: string | null;
  tags: string[];
  installs: number;
  isOfficial: boolean;
}

const CATEGORY_META: Record<Category, { label: string; icon: typeof Puzzle; className: string }> = {
  plugin: { label: 'Plugin', icon: Puzzle, className: 'text-purple-400 bg-purple-500/10' },
  integration: { label: 'Integration', icon: Plug, className: 'text-blue-400 bg-blue-500/10' },
  service: { label: 'Service', icon: Briefcase, className: 'text-emerald-400 bg-emerald-500/10' },
};

const EMPTY_FORM = { name: '', category: 'plugin' as Category, tagline: '', description: '', author: '', homepageUrl: '', version: '', tags: '' };

export default function MarketplacePage() {
  const [listings, setListings] = useState<Listing[]>([]);
  const [storageReady, setStorageReady] = useState(true);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [category, setCategory] = useState<Category | 'all'>('all');
  const [query, setQuery] = useState('');
  const [showSubmit, setShowSubmit] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);
  const [submitMsg, setSubmitMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/marketplace', { cache: 'no-store' });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Failed to load marketplace');
      setListings(json.data.listings);
      setStorageReady(json.data.storageReady);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return listings.filter((l) => {
      if (category !== 'all' && l.category !== category) return false;
      if (q) {
        const haystack = [l.name, l.tagline, l.author, ...l.tags].join(' ').toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [listings, category, query]);

  const submit = async () => {
    setSubmitting(true);
    setSubmitMsg(null);
    try {
      const res = await fetchWithAdminAuth('/api/v1/marketplace', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name,
          category: form.category,
          tagline: form.tagline,
          description: form.description || undefined,
          author: form.author,
          homepageUrl: form.homepageUrl || undefined,
          version: form.version || undefined,
          tags: form.tags ? form.tags.split(',').map((t) => t.trim()).filter(Boolean) : undefined,
        }),
      });
      const json = await res.json();
      if (!json.success) throw new Error(json.error || 'Submission failed');
      setSubmitMsg(`Submitted "${json.data.listing.name}" — it will appear once an operator publishes it.`);
      setForm(EMPTY_FORM);
      setShowSubmit(false);
    } catch (e) {
      setSubmitMsg(
        e instanceof MissingAdminTokenError
          ? 'Set your operator admin token first (see Alerts page), then retry.'
          : (e as Error).message
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DashboardLayout>
      <div className="space-y-6">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-12 h-12 rounded-xl bg-[var(--accent-blue-glow)] flex items-center justify-center text-[var(--accent-blue)]">
              <Store className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-[var(--text-primary)]">SkyNet Marketplace</h1>
              <p className="text-sm text-[var(--text-secondary)]">
                Plugins, integrations, and services for your SkyNet deployment
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setShowSubmit(true)}
              className="flex items-center gap-2 px-3 py-2 rounded-nav bg-[var(--accent-blue)]/10 hover:bg-[var(--accent-blue)]/20 border border-[var(--accent-blue)]/30 text-sm text-[var(--accent-blue)] transition-colors"
            >
              <PlusCircle className="w-4 h-4" />
              Submit listing
            </button>
            <button
              onClick={load}
              className="p-2 rounded-nav bg-white/5 hover:bg-white/10 border border-white/10 transition-colors"
              title="Refresh"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
            </button>
          </div>
        </div>

        {!storageReady && (
          <div className="flex items-start gap-3 p-4 rounded-xl bg-amber-500/5 border border-amber-500/20">
            <AlertTriangle className="w-5 h-5 text-amber-400 mt-0.5 shrink-0" />
            <p className="text-sm text-amber-300">
              Marketplace storage is not migrated yet — showing the curated catalog only.
              Run <code className="font-mono">npm run db:migrate</code> to enable community listings.
            </p>
          </div>
        )}

        {submitMsg && (
          <div className="flex items-center gap-3 p-4 rounded-xl bg-[var(--accent-blue)]/5 border border-[var(--accent-blue)]/20">
            <p className="text-sm text-[var(--text-secondary)]">{submitMsg}</p>
          </div>
        )}

        {error && (
          <div className="flex items-center gap-3 p-4 rounded-xl bg-red-500/5 border border-red-500/20">
            <AlertTriangle className="w-5 h-5 text-red-400 shrink-0" />
            <p className="text-sm text-[var(--text-primary)]">{error}</p>
          </div>
        )}

        {/* Filters */}
        <div className="flex flex-wrap items-center gap-3">
          {(['all', 'plugin', 'integration', 'service'] as const).map((c) => (
            <button
              key={c}
              onClick={() => setCategory(c)}
              className={`px-3 py-1.5 rounded-nav text-sm border transition-colors ${
                category === c
                  ? 'bg-[var(--accent-blue)]/15 border-[var(--accent-blue)]/40 text-[var(--accent-blue)]'
                  : 'bg-white/5 border-white/10 text-[var(--text-secondary)] hover:bg-white/10'
              }`}
            >
              {c === 'all' ? 'All' : CATEGORY_META[c].label + 's'}
            </button>
          ))}
          <div className="relative flex-1 min-w-[200px] max-w-sm ml-auto">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-secondary)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search listings..."
              className="w-full pl-9 pr-3 py-2 rounded-nav bg-white/5 border border-white/10 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-secondary)] focus:outline-none focus:border-[var(--accent-blue)]/40"
            />
          </div>
        </div>

        {/* Listing grid */}
        {visible.length === 0 && !loading ? (
          <div className="card-xdc text-center py-12 text-[var(--text-secondary)]">
            No listings match your filters.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {visible.map((l) => {
              const meta = CATEGORY_META[l.category] ?? CATEGORY_META.plugin;
              const Icon = meta.icon;
              return (
                <div key={l.slug} className="card-xdc flex flex-col gap-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className={`w-10 h-10 rounded-xl flex items-center justify-center ${meta.className}`}>
                      <Icon className="w-5 h-5" />
                    </div>
                    <div className="flex items-center gap-2">
                      {l.isOfficial && (
                        <span className="flex items-center gap-1 text-xs text-[var(--accent-blue)]">
                          <BadgeCheck className="w-4 h-4" /> Official
                        </span>
                      )}
                      <span className={`text-xs px-2 py-0.5 rounded-full ${meta.className}`}>{meta.label}</span>
                    </div>
                  </div>
                  <div>
                    <h3 className="font-semibold text-[var(--text-primary)]">{l.name}</h3>
                    <p className="text-sm text-[var(--text-secondary)] mt-1">{l.tagline}</p>
                  </div>
                  {l.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1.5">
                      {l.tags.map((t) => (
                        <span key={t} className="flex items-center gap-1 text-xs px-2 py-0.5 rounded-full bg-white/5 text-[var(--text-secondary)]">
                          <Tag className="w-3 h-3" />{t}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="mt-auto flex items-center justify-between text-xs text-[var(--text-secondary)] pt-2 border-t border-white/5">
                    <span>
                      {l.author}
                      {l.version ? ` · v${l.version}` : ''}
                    </span>
                    <span className="flex items-center gap-3">
                      {l.installs > 0 && (
                        <span className="flex items-center gap-1">
                          <Download className="w-3 h-3" />{l.installs.toLocaleString()}
                        </span>
                      )}
                      {l.homepageUrl && (
                        <a
                          href={l.homepageUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="flex items-center gap-1 text-[var(--accent-blue)] hover:underline"
                        >
                          <ExternalLink className="w-3 h-3" /> Details
                        </a>
                      )}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Submit modal */}
        {showSubmit && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setShowSubmit(false)}>
            <div className="card-xdc w-full max-w-lg space-y-4" onClick={(e) => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold text-[var(--text-primary)]">Submit a listing</h2>
                <button onClick={() => setShowSubmit(false)} className="p-1 rounded-nav hover:bg-white/10">
                  <X className="w-4 h-4 text-[var(--text-secondary)]" />
                </button>
              </div>
              <div className="space-y-3">
                <input
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  placeholder="Name *"
                  className="w-full px-3 py-2 rounded-nav bg-white/5 border border-white/10 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]/40"
                />
                <select
                  value={form.category}
                  onChange={(e) => setForm({ ...form, category: e.target.value as Category })}
                  className="w-full px-3 py-2 rounded-nav bg-white/5 border border-white/10 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]/40"
                >
                  <option value="plugin">Plugin</option>
                  <option value="integration">Integration</option>
                  <option value="service">Service</option>
                </select>
                <input
                  value={form.tagline}
                  onChange={(e) => setForm({ ...form, tagline: e.target.value })}
                  placeholder="Tagline * (one sentence)"
                  className="w-full px-3 py-2 rounded-nav bg-white/5 border border-white/10 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]/40"
                />
                <textarea
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  placeholder="Description"
                  rows={3}
                  className="w-full px-3 py-2 rounded-nav bg-white/5 border border-white/10 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]/40"
                />
                <input
                  value={form.author}
                  onChange={(e) => setForm({ ...form, author: e.target.value })}
                  placeholder="Author / organization *"
                  className="w-full px-3 py-2 rounded-nav bg-white/5 border border-white/10 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]/40"
                />
                <input
                  value={form.homepageUrl}
                  onChange={(e) => setForm({ ...form, homepageUrl: e.target.value })}
                  placeholder="Homepage URL (https://...)"
                  className="w-full px-3 py-2 rounded-nav bg-white/5 border border-white/10 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]/40"
                />
                <div className="flex gap-3">
                  <input
                    value={form.version}
                    onChange={(e) => setForm({ ...form, version: e.target.value })}
                    placeholder="Version"
                    className="w-1/2 px-3 py-2 rounded-nav bg-white/5 border border-white/10 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]/40"
                  />
                  <input
                    value={form.tags}
                    onChange={(e) => setForm({ ...form, tags: e.target.value })}
                    placeholder="Tags, comma separated"
                    className="w-1/2 px-3 py-2 rounded-nav bg-white/5 border border-white/10 text-sm text-[var(--text-primary)] focus:outline-none focus:border-[var(--accent-blue)]/40"
                  />
                </div>
              </div>
              <button
                onClick={submit}
                disabled={submitting}
                className="w-full py-2 rounded-nav bg-[var(--accent-blue)]/20 hover:bg-[var(--accent-blue)]/30 border border-[var(--accent-blue)]/40 text-sm text-[var(--accent-blue)] transition-colors disabled:opacity-50"
              >
                {submitting ? 'Submitting...' : 'Submit for review'}
              </button>
              <p className="text-xs text-[var(--text-secondary)]">
                Submissions require an operator token and are reviewed before they appear publicly.
              </p>
            </div>
          </div>
        )}
      </div>
    </DashboardLayout>
  );
}
