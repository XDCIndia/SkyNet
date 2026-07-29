'use client';

import { useState, useCallback, useRef, useEffect } from 'react';
import DashboardLayout from '@/components/DashboardLayout';
import { explainError } from '@/lib/error-dictionary';
import {
  Server,
  Copy,
  CheckCircle,
  AlertCircle,
  Terminal,
  Mail,
  Globe,
  Database,
  Radio,
  ArrowRight,
  ChevronLeft,
  Check,
} from 'lucide-react';
import { Button } from '@/components/ui/Button';
import { ICON_CARD, ICON_EMPTY } from '@/lib/design-tokens';
import { StepProgress, STEP_TITLES } from './step-progress';

// ── Types ────────────────────────────────────────────────────

interface RegistrationForm {
  name: string;
  host: string;
  rpcUrl: string;
  role: 'masternode' | 'fullnode' | 'archive' | 'rpc' | '';
  email: string;
  locationCity: string;
  locationCountry: string;
}

interface RegistrationResult {
  success: boolean;
  data?: {
    nodeId: string;
    name: string;
    host: string;
    role: string;
    createdAt: string;
    apiKey: string;
  };
  setupCommand?: string;
  error?: string;
  code?: string;
  message?: string;
  details?: Array<{ path?: string[]; message: string } | string>;
}

type FieldName = keyof RegistrationForm;
type FieldErrors = Partial<Record<FieldName, string>>;
type TouchedFields = Partial<Record<FieldName, boolean>>;

// ── Constants ────────────────────────────────────────────────

const ROLES = [
  { value: 'masternode', label: 'Masternode', description: 'Block producer with validator responsibilities', icon: <Radio className="w-5 h-5" />, color: 'text-[var(--warning)]' },
  { value: 'fullnode', label: 'Full Node', description: 'Full blockchain synchronization, no mining', icon: <Server className="w-5 h-5" />, color: 'text-[var(--success)]' },
  { value: 'archive', label: 'Archive Node', description: 'Complete historical state preservation', icon: <Database className="w-5 h-5" />, color: 'text-[var(--purple)]' },
  { value: 'rpc', label: 'RPC Node', description: 'Public API endpoint for dApp access', icon: <Globe className="w-5 h-5" />, color: 'text-[var(--accent-blue)]' },
];

const FIELD_RULES: Partial<Record<FieldName, string>> = {
  name: '3–50 chars, letters/numbers/dashes/underscores only',
  host: 'IP address (e.g. 192.168.1.1) or fully-qualified hostname',
  email: 'Valid email address — used for alerts and notifications',
};

// #127: auto-save partial progress so a closed-tab user can resume.
const STORAGE_KEY = 'skynet.register.form';

// ── Validation ───────────────────────────────────────────────

function validateField(field: FieldName, value: string): string | undefined {
  switch (field) {
    case 'name':
      if (!value.trim()) return 'Node name is required';
      if (value.trim().length < 3) return 'Name must be at least 3 characters';
      if (value.trim().length > 50) return 'Name must be 50 characters or fewer';
      if (!/^[a-zA-Z0-9_-]+$/.test(value.trim())) return 'Only letters, numbers, dashes, and underscores are allowed';
      return undefined;
    case 'host':
      if (!value.trim()) return 'Host / IP address is required';
      return undefined;
    case 'email':
      if (!value.trim()) return 'Email address is required';
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'Enter a valid email address';
      return undefined;
    default:
      return undefined;
  }
}

// ── Inline rule hint ─────────────────────────────────────────

function FieldHint({ id, text }: { id: string; text: string }) {
  return (
    <p id={id} className="mt-1 text-xs text-[var(--text-tertiary)]">
      {text}
    </p>
  );
}

// ── Inline error ─────────────────────────────────────────────

function FieldError({ id, message }: { id: string; message: string }) {
  return (
    <p id={id} role="alert" aria-live="polite" className="mt-1 text-xs text-[var(--critical)] flex items-center gap-1">
      <AlertCircle className="w-3 h-3 shrink-0" aria-hidden="true" />
      {message}
    </p>
  );
}

// ── Input class helper ────────────────────────────────────────

function inputClass(hasError: boolean, isValid: boolean): string {
  const base = 'w-full px-4 py-2 bg-[var(--bg-hover)] rounded-xl text-[var(--text-primary)] focus:outline-none transition-colors';
  if (hasError) return `${base} border border-[var(--critical)]`;
  if (isValid) return `${base} border border-[var(--success)]`;
  return `${base} border border-[var(--border-subtle)] focus:border-[var(--accent-blue)]`;
}

// ── Progress bar with step labels ────────────────────────────

// ── Main Page ────────────────────────────────────────────────

export default function RegisterPage() {
  const [form, setForm] = useState<RegistrationForm>({
    name: '',
    host: '',
    rpcUrl: '',
    role: '',
    email: '',
    locationCity: '',
    locationCountry: '',
  });

  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<RegistrationResult | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);
  const [copiedCommand, setCopiedCommand] = useState(false);
  const [step, setStep] = useState<1 | 2 | 3>(1);

  const [errors, setErrors] = useState<FieldErrors>({});
  const [touched, setTouched] = useState<TouchedFields>({});
  const [focusedField, setFocusedField] = useState<FieldName | null>(null);

  const debounceTimers = useRef<Partial<Record<FieldName, ReturnType<typeof setTimeout>>>>({});
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  // #127: resume partial progress from localStorage on mount.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as Partial<RegistrationForm> & { step?: 1 | 2 | 3 };
        setForm((prev) => ({
          ...prev,
          name: parsed.name ?? prev.name,
          host: parsed.host ?? prev.host,
          rpcUrl: parsed.rpcUrl ?? prev.rpcUrl,
          role: (parsed.role as RegistrationForm['role']) ?? prev.role,
          email: parsed.email ?? prev.email,
          locationCity: parsed.locationCity ?? prev.locationCity,
          locationCountry: parsed.locationCountry ?? prev.locationCountry,
        }));
        if (parsed.step && parsed.step >= 1 && parsed.step <= 3) {
          setStep(parsed.step);
        }
      }
    } catch {
      // Ignore corrupted storage.
    }
  }, []);

  // #127: auto-save form state to localStorage (debounced).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (result?.success) return; // don't overwrite after a successful registration

    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...form, step }));
      } catch {
        // Storage may be disabled in private mode.
      }
    }, 500);

    return () => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
    };
  }, [form, step, result?.success]);

  const clearSavedProgress = useCallback(() => {
    if (typeof window === 'undefined') return;
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }, []);

  // ── Field handlers ────────────────────────────────────────

  const handleChange = useCallback((field: FieldName, value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }));

    if (debounceTimers.current[field]) {
      clearTimeout(debounceTimers.current[field]);
    }
    debounceTimers.current[field] = setTimeout(() => {
      const err = validateField(field, value);
      setErrors((prev) => ({ ...prev, [field]: err }));
      setTouched((prev) => ({ ...prev, [field]: true }));
    }, 300);
  }, []);

  const handleBlur = useCallback(
    (field: FieldName) => {
      if (debounceTimers.current[field]) {
        clearTimeout(debounceTimers.current[field]);
      }
      const err = validateField(field, form[field]);
      setErrors((prev) => ({ ...prev, [field]: err }));
      setTouched((prev) => ({ ...prev, [field]: true }));
      setFocusedField(null);
    },
    [form]
  );

  const isFieldValid = (field: FieldName) =>
    !!touched[field] && !errors[field] && !!form[field];

  // ── Step navigation ───────────────────────────────────────

  const goToStep = (nextStep: 1 | 2 | 3) => {
    setStep(nextStep);
  };

  const handleNext = () => {
    const stepErrors: FieldErrors = {};
    if (step === 1) {
      const nameErr = validateField('name', form.name);
      if (nameErr) stepErrors.name = nameErr;
      const hostErr = validateField('host', form.host);
      if (hostErr) stepErrors.host = hostErr;
      if (!form.role) stepErrors.role = 'Please select a node role';
    }
    if (step === 2) {
      const emailErr = validateField('email', form.email);
      if (emailErr) stepErrors.email = emailErr;
    }
    if (Object.keys(stepErrors).length > 0) {
      setErrors((prev) => ({ ...prev, ...stepErrors }));
      const newTouched: TouchedFields = { ...touched };
      Object.keys(stepErrors).forEach((k) => { newTouched[k as FieldName] = true; });
      setTouched(newTouched);
      return;
    }
    if (step < 3) setStep((s) => ((s + 1) as 1 | 2 | 3));
  };

  // ── Submit ────────────────────────────────────────────────

  const handleSubmit = async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/v1/nodes/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: form.name,
          host: form.host,
          rpcUrl: form.rpcUrl || undefined,
          role: form.role,
          email: form.email,
          locationCity: form.locationCity || undefined,
          locationCountry: form.locationCountry || undefined,
        }),
      });

      const data: RegistrationResult = await response.json();

      if (data.success) {
        setResult(data);
        clearSavedProgress();
      } else if (data.details && Array.isArray(data.details)) {
        // Map zod details[] to per-field errors
        const apiErrors: FieldErrors = {};
        const newTouched: TouchedFields = { ...touched };
        data.details.forEach((detail) => {
          const fieldPath = typeof detail === 'string' ? null : detail.path?.[0];
          const message = typeof detail === 'string' ? detail : detail.message;
          if (fieldPath && fieldPath in form) {
            apiErrors[fieldPath as FieldName] = message;
            newTouched[fieldPath as FieldName] = true;
          }
        });
        setErrors((prev) => ({ ...prev, ...apiErrors }));
        setTouched(newTouched);
        // Also surface a humanized banner via the error dictionary (#123)
        const explained = explainError({ code: data.code, error: data.error, message: data.message });
        setResult({
          success: false,
          error: explained.nextStep
            ? `${explained.headline} ${explained.nextStep}`
            : explained.headline,
        });
      } else {
        // No zod details — humanize via dictionary (#123)
        const explained = explainError({ code: data.code, error: data.error, message: data.message });
        setResult({
          success: false,
          error: explained.nextStep
            ? `${explained.headline} ${explained.nextStep}`
            : explained.headline,
        });
      }
    } catch (error) {
      const explained = explainError({ message: error instanceof Error ? error.message : String(error) });
      setResult({
        success: false,
        error: explained.headline,
      });
    } finally {
      setLoading(false);
    }
  };

  const handleCopy = (text: string, type: 'key' | 'command') => {
    navigator.clipboard.writeText(text);
    if (type === 'key') {
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 2000);
    } else {
      setCopiedCommand(true);
      setTimeout(() => setCopiedCommand(false), 2000);
    }
  };

  // ── Success screen ────────────────────────────────────────

  if (result?.success) {
    return (
      <DashboardLayout>
      <div className="min-h-screen bg-[var(--bg-body)] p-4 md:p-6">
        <div className="max-w-2xl mx-auto">
          <div className="text-center mb-8">
            <div className="w-16 h-16 rounded-full bg-[var(--success)]/10 flex items-center justify-center mx-auto mb-4">
              <CheckCircle className={`${ICON_EMPTY} text-[var(--success)]`} />
            </div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)] mb-2">Registration Complete!</h1>
            <p className="text-[var(--text-secondary)]">Your node has been registered successfully.</p>
          </div>

          <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-6 mb-6">
            <div className="flex items-center gap-2 mb-4">
              <AlertCircle className={`${ICON_CARD} text-[var(--warning)]`} />
              <h2 className="text-base font-medium text-[var(--text-primary)]">Save Your API Key</h2>
            </div>
            <p className="text-sm text-[var(--text-secondary)] mb-4">
              This API key will only be shown once. Store it securely — you will need it to configure your node agent.
            </p>
            <div className="flex items-center gap-3 p-4 bg-[var(--bg-hover)] rounded-xl border border-[var(--warning)]/20">
              <code className="flex-1 font-mono text-sm text-[var(--accent-blue)] break-all">
                {result.data?.apiKey}
              </code>
              <button
                onClick={() => handleCopy(result.data?.apiKey || '', 'key')}
                className="p-2 hover:bg-[var(--bg-body)] rounded-xl transition-colors flex-shrink-0"
                aria-label={copiedKey ? 'API key copied' : 'Copy API key'}
              >
                {copiedKey ? (
                  <CheckCircle className="w-5 h-5 text-[var(--success)]" />
                ) : (
                  <Copy className="w-5 h-5 text-[var(--text-secondary)]" />
                )}
              </button>
            </div>
          </div>

          <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-6 mb-6">
            <div className="flex items-center gap-2 mb-4">
              <Terminal className={`${ICON_CARD} text-[var(--accent-blue)]`} />
              <h2 className="text-base font-medium text-[var(--text-primary)]">Agent Installation</h2>
            </div>
            <p className="text-sm text-[var(--text-secondary)] mb-4">
              Run this command on your server to install and configure the XDC SkyNet agent:
            </p>
            <div className="relative">
              <pre className="p-4 bg-[var(--bg-body)] rounded-xl border border-[var(--border-subtle)] overflow-x-auto">
                <code className="text-sm font-mono text-[var(--text-secondary)]">
                  {result.setupCommand}
                </code>
              </pre>
              <button
                onClick={() => handleCopy(result.setupCommand || '', 'command')}
                className="absolute top-2 right-2 p-2 hover:bg-[var(--bg-hover)] rounded-xl transition-colors"
                aria-label={copiedCommand ? 'Command copied' : 'Copy command'}
              >
                {copiedCommand ? (
                  <CheckCircle className="w-4 h-4 text-[var(--success)]" />
                ) : (
                  <Copy className="w-4 h-4 text-[var(--text-secondary)]" />
                )}
              </button>
            </div>
          </div>

          <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-6 mb-6">
            <h3 className="text-sm font-medium text-[var(--text-tertiary)] uppercase tracking-wider mb-4">Node Details</h3>
            <div className="grid grid-cols-2 gap-4">
              <div>
                <p className="text-xs text-[var(--text-tertiary)]">Name</p>
                <p className="text-sm font-medium text-[var(--text-primary)]">{result.data?.name}</p>
              </div>
              <div>
                <p className="text-xs text-[var(--text-tertiary)]">Role</p>
                <p className="text-sm font-medium text-[var(--text-primary)] capitalize">{result.data?.role}</p>
              </div>
              <div>
                <p className="text-xs text-[var(--text-tertiary)]">Host</p>
                <p className="text-sm font-medium text-[var(--accent-blue)]">{result.data?.host}</p>
              </div>
              <div>
                <p className="text-xs text-[var(--text-tertiary)]">Created</p>
                <p className="text-sm font-medium text-[var(--text-primary)]">
                  {new Date(result.data?.createdAt || '').toLocaleString()}
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-3">
            <a href="/" className="flex-1 px-4 py-3 bg-[var(--accent-blue)] text-[var(--text-primary)] rounded-xl text-center font-medium hover:bg-[var(--accent-blue)]/90 transition-colors">
              Go to Dashboard
            </a>
            <a href="/explorer" className="flex-1 px-4 py-3 bg-[var(--bg-hover)] text-[var(--text-primary)] rounded-xl text-center font-medium hover:bg-[var(--bg-hover)]/80 transition-colors">
              View Network Explorer
            </a>
          </div>
        </div>
      </div>
      </DashboardLayout>
    );
  }

  // ── Form screen ───────────────────────────────────────────

  return (
    <DashboardLayout>
      <div className="min-h-screen bg-[var(--bg-body)] p-4 md:p-6">
        <div className="max-w-2xl mx-auto">
          {/* Back nav */}
          <div className="flex items-center gap-4 mb-8">
            {step === 1 ? (
              <a
                href="/explorer"
                className="flex items-center gap-1 text-sm text-[var(--text-secondary)] hover:text-[var(--accent-blue)] transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
                Back to Explorer
              </a>
            ) : (
              <button
                onClick={() => goToStep((step - 1) as 1 | 2 | 3)}
                className="flex items-center gap-1 text-sm text-[var(--text-secondary)] hover:text-[var(--accent-blue)] transition-colors"
              >
                <ChevronLeft className="w-4 h-4" />
                Back
              </button>
            )}
          </div>

          <div className="text-center mb-8">
            <div className="w-14 h-14 rounded-xl bg-gradient-to-br from-[var(--accent-blue)]/20 to-[var(--success)]/20 flex items-center justify-center mx-auto mb-4 border border-[var(--accent-blue)]/30">
              <Server className="w-7 h-7 text-[var(--accent-blue)]" />
            </div>
            <h1 className="text-2xl font-medium text-[var(--text-primary)] mb-2">Register Your Node</h1>
            <p className="text-[var(--text-secondary)]">Join the XDC SkyNet monitoring network</p>
          </div>

          {/* Progress with step label */}
          <StepProgress currentStep={step} totalSteps={3} />

          {/* Form card */}
          <div className="bg-[var(--bg-card)] rounded-xl border border-[var(--border-subtle)] p-6">
            {step === 1 && (
              <>
                <h2 className="text-base font-medium text-[var(--text-primary)] mb-4">Node Configuration</h2>

                <div className="space-y-4">
                  {/* Node Name */}
                  <div>
                    <label htmlFor="reg-name" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
                      Node Name <span aria-hidden="true" className="text-[var(--critical)]">*</span>
                      {isFieldValid('name') && (
                        <Check className="inline w-3.5 h-3.5 ml-1 text-[var(--success)]" aria-label="Valid" />
                      )}
                    </label>
                    {(focusedField === 'name' || !form.name) && FIELD_RULES.name && (
                      <FieldHint id="reg-name-hint" text={FIELD_RULES.name} />
                    )}
                    <input
                      id="reg-name"
                      type="text"
                      value={form.name}
                      onChange={(e) => handleChange('name', e.target.value)}
                      onBlur={() => handleBlur('name')}
                      onFocus={() => setFocusedField('name')}
                      placeholder="e.g., my-xdc-node-01"
                      aria-required="true"
                      aria-invalid={touched.name && !!errors.name ? 'true' : 'false'}
                      aria-describedby={[
                        (focusedField === 'name' || !form.name) && FIELD_RULES.name ? 'reg-name-hint' : '',
                        touched.name && errors.name ? 'reg-name-error' : '',
                      ].filter(Boolean).join(' ') || undefined}
                      className={inputClass(!!touched.name && !!errors.name, isFieldValid('name'))}
                    />
                    {touched.name && errors.name && <FieldError id="reg-name-error" message={errors.name} />}
                  </div>

                  {/* Host */}
                  <div>
                    <label htmlFor="reg-host" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
                      Host / IP Address <span aria-hidden="true" className="text-[var(--critical)]">*</span>
                      {isFieldValid('host') && (
                        <Check className="inline w-3.5 h-3.5 ml-1 text-[var(--success)]" aria-label="Valid" />
                      )}
                    </label>
                    {(focusedField === 'host' || !form.host) && FIELD_RULES.host && (
                      <FieldHint id="reg-host-hint" text={FIELD_RULES.host} />
                    )}
                    <input
                      id="reg-host"
                      type="text"
                      value={form.host}
                      onChange={(e) => handleChange('host', e.target.value)}
                      onBlur={() => handleBlur('host')}
                      onFocus={() => setFocusedField('host')}
                      placeholder="e.g., 192.168.1.100 or node.example.com"
                      aria-required="true"
                      aria-invalid={touched.host && !!errors.host ? 'true' : 'false'}
                      aria-describedby={[
                        (focusedField === 'host' || !form.host) && FIELD_RULES.host ? 'reg-host-hint' : '',
                        touched.host && errors.host ? 'reg-host-error' : '',
                      ].filter(Boolean).join(' ') || undefined}
                      className={inputClass(!!touched.host && !!errors.host, isFieldValid('host'))}
                    />
                    {touched.host && errors.host && <FieldError id="reg-host-error" message={errors.host} />}
                  </div>

                  {/* RPC URL */}
                  <div>
                    <label htmlFor="reg-rpcUrl" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
                      RPC URL <span className="text-[var(--text-tertiary)] font-normal">(Optional)</span>
                    </label>
                    <input
                      id="reg-rpcUrl"
                      type="url"
                      value={form.rpcUrl}
                      onChange={(e) => setForm({ ...form, rpcUrl: e.target.value })}
                      placeholder="e.g., http://localhost:8989"
                      className={inputClass(false, false)}
                    />
                  </div>

                  {/* Role */}
                  <div>
                    <span className="block text-sm font-medium text-[var(--text-secondary)] mb-3">
                      Node Role <span aria-hidden="true" className="text-[var(--critical)]">*</span>
                    </span>
                    <div
                      role="radiogroup"
                      aria-label="Node role"
                      aria-describedby={touched.role && errors.role ? 'reg-role-error' : undefined}
                      className="grid grid-cols-1 sm:grid-cols-2 gap-3"
                    >
                      {ROLES.map((role) => (
                        <button
                          key={role.value}
                          type="button"
                          role="radio"
                          aria-checked={form.role === role.value}
                          aria-label={`${role.label}: ${role.description}`}
                          onClick={() => {
                            setForm({ ...form, role: role.value as RegistrationForm['role'] });
                            setErrors((prev) => ({ ...prev, role: undefined }));
                            setTouched((prev) => ({ ...prev, role: true }));
                          }}
                          className={`flex items-start gap-3 p-4 rounded-xl border text-left transition-all ${
                            form.role === role.value
                              ? 'border-[var(--accent-blue)] bg-[var(--accent-blue)]/5'
                              : 'border-[var(--border-subtle)] hover:border-[var(--accent-blue)]/50'
                          }`}
                        >
                          <div className={role.color}>{role.icon}</div>
                          <div>
                            <p className="font-medium text-[var(--text-primary)]">{role.label}</p>
                            <p className="text-xs text-[var(--text-tertiary)]">{role.description}</p>
                          </div>
                        </button>
                      ))}
                    </div>
                    {touched.role && errors.role && <FieldError id="reg-role-error" message={errors.role} />}
                  </div>
                </div>

                <Button
                  type="button"
                  variant="primary"
                  size="lg"
                  onClick={handleNext}
                  className="w-full mt-6"
                >
                  Continue
                  <ArrowRight className="w-4 h-4" />
                </Button>
              </>
            )}

            {step === 2 && (
              <>
                <h2 className="text-base font-medium text-[var(--text-primary)] mb-4">Contact Information</h2>

                <div className="space-y-4">
                  {/* Email */}
                  <div>
                    <label htmlFor="reg-email" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
                      <div className="flex items-center gap-2">
                        <Mail className="w-4 h-4" />
                        Email Address <span aria-hidden="true" className="text-[var(--critical)]">*</span>
                        {isFieldValid('email') && (
                          <Check className="w-3.5 h-3.5 text-[var(--success)]" aria-label="Valid" />
                        )}
                      </div>
                    </label>
                    {(focusedField === 'email' || !form.email) && FIELD_RULES.email && (
                      <FieldHint id="reg-email-hint" text={FIELD_RULES.email} />
                    )}
                    <input
                      id="reg-email"
                      type="email"
                      value={form.email}
                      onChange={(e) => handleChange('email', e.target.value)}
                      onBlur={() => handleBlur('email')}
                      onFocus={() => setFocusedField('email')}
                      placeholder="admin@example.com"
                      aria-required="true"
                      aria-invalid={touched.email && !!errors.email ? 'true' : 'false'}
                      aria-describedby={[
                        (focusedField === 'email' || !form.email) && FIELD_RULES.email ? 'reg-email-hint' : '',
                        touched.email && errors.email ? 'reg-email-error' : '',
                      ].filter(Boolean).join(' ') || undefined}
                      className={inputClass(!!touched.email && !!errors.email, isFieldValid('email'))}
                    />
                    {touched.email && errors.email && <FieldError id="reg-email-error" message={errors.email} />}
                  </div>

                  {/* Location */}
                  <div className="grid grid-cols-2 gap-4">
                    <div>
                      <label htmlFor="reg-city" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
                        City <span className="text-[var(--text-tertiary)] font-normal">(Optional)</span>
                      </label>
                      <input
                        id="reg-city"
                        type="text"
                        value={form.locationCity}
                        onChange={(e) => setForm({ ...form, locationCity: e.target.value })}
                        placeholder="e.g., Singapore"
                        className={inputClass(false, false)}
                      />
                    </div>
                    <div>
                      <label htmlFor="reg-country" className="block text-sm font-medium text-[var(--text-secondary)] mb-1">
                        Country Code <span className="text-[var(--text-tertiary)] font-normal">(Optional)</span>
                      </label>
                      <input
                        id="reg-country"
                        type="text"
                        value={form.locationCountry}
                        onChange={(e) => setForm({ ...form, locationCountry: e.target.value.toUpperCase() })}
                        placeholder="e.g., SG"
                        maxLength={2}
                        className={`${inputClass(false, false)} uppercase`}
                      />
                    </div>
                  </div>
                </div>

                {/* API error banner with zod details[] */}
                {result?.error && (
                  <div
                    role="alert"
                    aria-live="assertive"
                    className="mt-4 p-3 bg-[var(--critical)]/10 border border-[var(--critical)]/20 rounded-xl text-[var(--critical)] text-sm"
                  >
                    <strong>{result.error}</strong>
                    {result.details && Array.isArray(result.details) && result.details.length > 0 && (
                      <ul className="list-disc ml-5 mt-1 space-y-1">
                        {result.details.map((d, i) => (
                          <li key={i} className="text-xs">
                            {typeof d === 'string' ? d : d.message}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="flex gap-3 mt-6">
                  <Button
                    type="button"
                    variant="secondary"
                    size="lg"
                    onClick={() => goToStep(1)}
                    className="flex-1"
                  >
                    Back
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    onClick={handleNext}
                    className="flex-1"
                  >
                    Continue to Review
                    <ArrowRight className="w-4 h-4" />
                  </Button>
                </div>
              </>
            )}

            {step === 3 && (
              <>
                <h2 className="text-base font-medium text-[var(--text-primary)] mb-4">Review & Confirm</h2>

                <div className="space-y-4">
                  <div className="bg-[var(--bg-hover)] rounded-xl border border-[var(--border-subtle)] p-4">
                    <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wider mb-3">Node Configuration</h3>
                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                      <div>
                        <dt className="text-[var(--text-tertiary)]">Name</dt>
                        <dd className="font-medium text-[var(--text-primary)]">{form.name}</dd>
                      </div>
                      <div>
                        <dt className="text-[var(--text-tertiary)]">Host</dt>
                        <dd className="font-medium text-[var(--accent-blue)]">{form.host}</dd>
                      </div>
                      <div>
                        <dt className="text-[var(--text-tertiary)]">Role</dt>
                        <dd className="font-medium text-[var(--text-primary)] capitalize">{form.role}</dd>
                      </div>
                      {form.rpcUrl && (
                        <div>
                          <dt className="text-[var(--text-tertiary)]">RPC URL</dt>
                          <dd className="font-medium text-[var(--text-primary)] break-all">{form.rpcUrl}</dd>
                        </div>
                      )}
                    </dl>
                  </div>

                  <div className="bg-[var(--bg-hover)] rounded-xl border border-[var(--border-subtle)] p-4">
                    <h3 className="text-xs font-medium text-[var(--text-tertiary)] uppercase tracking-wider mb-3">Contact Information</h3>
                    <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
                      <div>
                        <dt className="text-[var(--text-tertiary)]">Email</dt>
                        <dd className="font-medium text-[var(--text-primary)]">{form.email}</dd>
                      </div>
                      {form.locationCity && (
                        <div>
                          <dt className="text-[var(--text-tertiary)]">City</dt>
                          <dd className="font-medium text-[var(--text-primary)]">{form.locationCity}</dd>
                        </div>
                      )}
                      {form.locationCountry && (
                        <div>
                          <dt className="text-[var(--text-tertiary)]">Country</dt>
                          <dd className="font-medium text-[var(--text-primary)]">{form.locationCountry}</dd>
                        </div>
                      )}
                    </dl>
                  </div>
                </div>

                {/* API error banner with zod details[] */}
                {result?.error && (
                  <div
                    role="alert"
                    aria-live="assertive"
                    className="mt-4 p-3 bg-[var(--critical)]/10 border border-[var(--critical)]/20 rounded-xl text-[var(--critical)] text-sm"
                  >
                    <strong>{result.error}</strong>
                    {result.details && Array.isArray(result.details) && result.details.length > 0 && (
                      <ul className="list-disc ml-5 mt-1 space-y-1">
                        {result.details.map((d, i) => (
                          <li key={i} className="text-xs">
                            {typeof d === 'string' ? d : d.message}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                <div className="flex gap-3 mt-6">
                  <Button
                    type="button"
                    variant="secondary"
                    size="lg"
                    onClick={() => goToStep(2)}
                    className="flex-1"
                  >
                    Back
                  </Button>
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    loading={loading}
                    onClick={handleSubmit}
                    className="flex-1"
                  >
                    {loading ? 'Registering...' : 'Complete Registration'}
                  </Button>
                </div>
              </>
            )}
          </div>

          <div className="mt-8 text-center text-sm text-[var(--text-tertiary)]">
            <p>By registering, you agree to participate in the XDC SkyNet monitoring network.</p>
            <p className="mt-2">Your node data will be used for network health analysis and alerting.</p>
          </div>
        </div>
      </div>
    </DashboardLayout>
  );
}
