'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { Button } from '@/components/ui/Button';

// ── Types ────────────────────────────────────────────────────

interface RegistrationResult {
  success: boolean;
  data?: {
    nodeId: string;
    name: string;
    apiKey: string;
    createdAt: string;
  };
  setupCommand?: string;
  error?: string;
  details?: Array<{ path?: string[]; message: string } | string>;
}

interface FormValues {
  name: string;
  host: string;
  rpcUrl: string;
  role: string;
  clientType: string;
  network: string;
  email: string;
  locationCity: string;
  locationCountry: string;
}

type FieldName = keyof FormValues;
type FieldErrors = Partial<Record<FieldName, string>>;
type TouchedFields = Partial<Record<FieldName, boolean>>;

// ── Constants ────────────────────────────────────────────────

const ROLES = [
  { value: 'masternode', label: 'Masternode', description: 'Block producer with validator responsibilities', icon: '◆', color: 'var(--warning)' },
  { value: 'fullnode', label: 'Full Node', description: 'Full blockchain sync, no mining', icon: '⬡', color: 'var(--success)' },
  { value: 'archive', label: 'Archive Node', description: 'Complete historical state preservation', icon: '⊟', color: '#BF5AF2' },
  { value: 'rpc', label: 'RPC Node', description: 'Public API endpoint for dApp access', icon: '⊕', color: '#0A84FF' },
];

const CLIENTS = ['geth', 'erigon', 'nethermind', 'reth', 'other'];
const NETWORKS = ['mainnet', 'apothem'];

const STEPS = [
  { number: 1, title: 'Node Identity', description: 'Role and basic identification' },
  { number: 2, title: 'Connection', description: 'Host and RPC endpoint' },
  { number: 3, title: 'Contact & Config', description: 'Alerts and optional details' },
];

const SESSION_KEY = 'v2-register-form';

const FIELD_RULES: Partial<Record<FieldName, string>> = {
  name: '3–50 chars · letters, numbers, dashes, underscores only',
  host: 'IP address (e.g. 192.168.1.1) or hostname (e.g. node.example.com)',
  rpcUrl: 'Full URL with protocol (e.g. http://192.168.1.1:8545)',
  email: 'Valid email address (e.g. ops@example.com)',
};

const EMPTY_FORM: FormValues = {
  name: '',
  host: '',
  rpcUrl: '',
  role: '',
  clientType: 'geth',
  network: 'mainnet',
  email: '',
  locationCity: '',
  locationCountry: '',
};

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
    case 'rpcUrl':
      if (!value.trim()) return 'RPC URL is required';
      if (!/^https?:\/\/.+/.test(value.trim())) return 'RPC URL must start with http:// or https://';
      return undefined;
    case 'email':
      if (value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'Enter a valid email address';
      return undefined;
    default:
      return undefined;
  }
}

function validateStep(step: number, form: FormValues): FieldErrors {
  const errs: FieldErrors = {};
  if (step === 1) {
    const nameErr = validateField('name', form.name);
    if (nameErr) errs.name = nameErr;
    if (!form.role) errs.role = 'Please select a node role';
  }
  if (step === 2) {
    const hostErr = validateField('host', form.host);
    if (hostErr) errs.host = hostErr;
    const rpcErr = validateField('rpcUrl', form.rpcUrl);
    if (rpcErr) errs.rpcUrl = rpcErr;
  }
  if (step === 3) {
    const emailErr = validateField('email', form.email);
    if (emailErr) errs.email = emailErr;
  }
  return errs;
}

// ── Styles ───────────────────────────────────────────────────

function inputStyle(hasError: boolean, isValid: boolean): React.CSSProperties {
  return {
    width: '100%',
    padding: '10px 14px',
    borderRadius: 10,
    background: 'var(--bg-input)',
    border: `1px solid ${
      hasError
        ? 'rgba(255,69,58,0.5)'
        : isValid
        ? 'rgba(48,209,88,0.4)'
        : 'rgba(255,255,255,0.09)'
    }`,
    color: 'var(--text-primary)',
    fontSize: 13,
    outline: 'none',
    boxSizing: 'border-box',
    fontFamily: "'Outfit',-apple-system,sans-serif",
    transition: 'border-color 0.2s',
  };
}

// ── Field component ──────────────────────────────────────────

interface FieldProps {
  id: string;
  label: string;
  required?: boolean;
  error?: string;
  touched?: boolean;
  value: string;
  hint?: string;
  children: (describedBy: string) => React.ReactNode;
}

function Field({ id, label, required, error, touched, value, hint, children }: FieldProps) {
  const isValid = touched && !error && !!value;
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint ? hintId : '', error && touched ? errorId : ''].filter(Boolean).join(' ');

  return (
    <div>
      <label
        htmlFor={id}
        style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 4, display: 'flex', alignItems: 'center', gap: 4 }}
      >
        {label}
        {required && <span aria-hidden="true" style={{ color: 'rgba(255,69,58,0.8)' }}>*</span>}
        {isValid && (
          <span aria-hidden="true" style={{ marginLeft: 'auto', color: 'var(--success)', fontSize: 12 }}>
            ✓
          </span>
        )}
      </label>
      {hint && (
        <p
          id={hintId}
          style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 5, lineHeight: 1.4 }}
        >
          {hint}
        </p>
      )}
      {children(describedBy)}
      {touched && error && (
        <div
          id={errorId}
          role="alert"
          aria-live="polite"
          style={{ fontSize: 12, color: 'var(--critical)', marginTop: 4, display: 'flex', alignItems: 'center', gap: 4 }}
        >
          <span aria-hidden="true">⚠</span> {error}
        </div>
      )}
    </div>
  );
}

// ── Step Progress Header ─────────────────────────────────────

function StepHeader({ currentStep }: { currentStep: number }) {
  const step = STEPS[currentStep - 1]!; // currentStep is 1..STEPS.length
  return (
    <div style={{ marginBottom: 24 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 14 }}>
        {STEPS.map((s, i) => (
          <div key={s.number} style={{ display: 'flex', alignItems: 'center', gap: 8, flex: i < STEPS.length - 1 ? 1 : undefined }}>
            <div
              aria-current={currentStep === s.number ? 'step' : undefined}
              style={{
                width: 28,
                height: 28,
                borderRadius: '50%',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: 12,
                fontWeight: 700,
                flexShrink: 0,
                background:
                  currentStep > s.number
                    ? 'rgba(48,209,88,0.15)'
                    : currentStep === s.number
                    ? 'rgba(0,212,255,0.12)'
                    : 'rgba(255,255,255,0.04)',
                border: `1px solid ${
                  currentStep > s.number
                    ? 'rgba(48,209,88,0.3)'
                    : currentStep === s.number
                    ? 'rgba(0,212,255,0.3)'
                    : 'rgba(255,255,255,0.08)'
                }`,
                color:
                  currentStep > s.number
                    ? 'var(--success)'
                    : currentStep === s.number
                    ? 'var(--accent-blue)'
                    : "var(--text-secondary)",
                transition: 'all 0.3s',
              }}
            >
              {currentStep > s.number ? '✓' : s.number}
            </div>
            {i < STEPS.length - 1 && (
              <div
                style={{
                  flex: 1,
                  height: 1,
                  background:
                    currentStep > s.number
                      ? 'rgba(48,209,88,0.3)'
                      : 'rgba(255,255,255,0.07)',
                  transition: 'background 0.3s',
                }}
              />
            )}
          </div>
        ))}
      </div>
      <div>
        <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 2, letterSpacing: '0.08em' }}>
          STEP {step.number} OF {STEPS.length}
        </p>
        <h2 style={{ fontSize: 16, fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>{step.title}</h2>
        <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>{step.description}</p>
      </div>
    </div>
  );
}

// ── Main Page ────────────────────────────────────────────────

export default function V2RegisterPage() {
  const [currentStep, setCurrentStep] = useState(1);
  const [pageState, setPageState] = useState<'form' | 'success'>('form');
  const [result, setResult] = useState<RegistrationResult | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [copied, setCopied] = useState(false);

  const [form, setForm] = useState<FormValues>(EMPTY_FORM);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [touched, setTouched] = useState<TouchedFields>({});
  const [focusedField, setFocusedField] = useState<FieldName | null>(null);

  // Debounce refs per field
  const debounceTimers = useRef<Partial<Record<FieldName, ReturnType<typeof setTimeout>>>>({});

  // Clear any pending debounce timers on unmount (#462)
  useEffect(() => {
    const timers = debounceTimers.current;
    return () => {
      Object.values(timers).forEach((t) => {
        if (t) clearTimeout(t);
      });
    };
  }, []);

  // ── Session persistence ──────────────────────────────────

  useEffect(() => {
    try {
      const saved = sessionStorage.getItem(SESSION_KEY);
      if (saved) {
        const parsed = JSON.parse(saved) as { form?: FormValues; step?: number };
        if (parsed.form) setForm({ ...EMPTY_FORM, ...parsed.form });
        if (parsed.step && parsed.step >= 1 && parsed.step <= STEPS.length) {
          setCurrentStep(parsed.step);
        }
      }
    } catch {
      // Ignore parse errors
    }
  }, []);

  useEffect(() => {
    if (pageState === 'form') {
      try {
        sessionStorage.setItem(SESSION_KEY, JSON.stringify({ form, step: currentStep }));
      } catch {
        // Ignore storage errors
      }
    }
  }, [form, currentStep, pageState]);

  // ── Field change handler with debounced validation ────────

  const handleChange = useCallback(
    (field: FieldName, value: string) => {
      setForm((prev) => ({ ...prev, [field]: value }));

      // Clear existing debounce
      if (debounceTimers.current[field]) {
        clearTimeout(debounceTimers.current[field]);
      }

      // Debounce validation at 300ms
      debounceTimers.current[field] = setTimeout(() => {
        const err = validateField(field, value);
        setErrors((prev) => ({ ...prev, [field]: err }));
        setTouched((prev) => ({ ...prev, [field]: true }));
      }, 300);
    },
    []
  );

  const handleBlur = useCallback((field: FieldName) => {
    // Cancel debounce and validate immediately on blur
    if (debounceTimers.current[field]) {
      clearTimeout(debounceTimers.current[field]);
    }
    const value = form[field];
    const err = validateField(field, value);
    setErrors((prev) => ({ ...prev, [field]: err }));
    setTouched((prev) => ({ ...prev, [field]: true }));
    setFocusedField(null);
  }, [form]);

  // ── Step navigation ───────────────────────────────────────

  const handleNext = () => {
    const stepErrors = validateStep(currentStep, form);
    if (Object.keys(stepErrors).length > 0) {
      setErrors((prev) => ({ ...prev, ...stepErrors }));
      // Mark all step fields as touched
      const newTouched: TouchedFields = { ...touched };
      Object.keys(stepErrors).forEach((k) => {
        newTouched[k as FieldName] = true;
      });
      setTouched(newTouched);
      return;
    }
    setCurrentStep((s) => Math.min(s + 1, STEPS.length) as 1 | 2 | 3);
  };

  const handleBack = () => {
    setCurrentStep((s) => Math.max(s - 1, 1) as 1 | 2 | 3);
  };

  // ── Submit ────────────────────────────────────────────────

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // Validate final step
    const stepErrors = validateStep(currentStep, form);
    if (Object.keys(stepErrors).length > 0) {
      setErrors((prev) => ({ ...prev, ...stepErrors }));
      const newTouched: TouchedFields = { ...touched };
      Object.keys(stepErrors).forEach((k) => {
        newTouched[k as FieldName] = true;
      });
      setTouched(newTouched);
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch('/api/v1/nodes/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(form),
      });
      const data: RegistrationResult = await res.json();
      setResult(data);

      if (data.success) {
        // Clear persisted progress on success
        try { sessionStorage.removeItem(SESSION_KEY); } catch { /* ignore */ }
        setPageState('success');
      } else if (data.details && Array.isArray(data.details)) {
        // Map API validation details[] to per-field errors
        const apiErrors: FieldErrors = {};
        const newTouched: TouchedFields = { ...touched };
        data.details.forEach((detail) => {
          const fieldPath = typeof detail === 'string' ? null : detail.path?.[0];
          const message = typeof detail === 'string' ? detail : detail.message;
          if (fieldPath && fieldPath in EMPTY_FORM) {
            apiErrors[fieldPath as FieldName] = message;
            newTouched[fieldPath as FieldName] = true;
          }
        });
        setErrors((prev) => ({ ...prev, ...apiErrors }));
        setTouched(newTouched);
      }
    } catch {
      setResult({ success: false, error: 'Network error. Please try again.' });
    } finally {
      setSubmitting(false);
    }
  };

  const copyApiKey = async () => {
    if (result?.data?.apiKey) {
      await navigator.clipboard.writeText(result.data.apiKey);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  // ── Helper: is field valid (touched + no error + has value) ──

  const isFieldValid = (field: FieldName) =>
    !!touched[field] && !errors[field] && !!form[field];

  // ── Success screen ────────────────────────────────────────

  if (pageState === 'success' && result?.data) {
    return (
      <div style={{ maxWidth: 600, margin: '0 auto', opacity: 1 }}>
        <div className="glass-card" style={{ padding: 32 }}>
          <div style={{ textAlign: 'center', marginBottom: 28 }}>
            <div style={{ fontSize: 48, marginBottom: 12 }} aria-hidden="true">✓</div>
            <h1 style={{ fontSize: 22, fontWeight: 800, color: 'var(--success)', margin: 0, marginBottom: 8 }}>Node Registered!</h1>
            <p style={{ fontSize: 13, color: 'var(--text-secondary)', margin: 0 }}>
              <strong style={{ color: 'var(--text-primary)' }}>{result.data.name}</strong> has been added to your fleet
            </p>
          </div>

          <div style={{ marginBottom: 16 }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>NODE ID</div>
            <div style={{ padding: '10px 14px', borderRadius: 10, background: 'rgba(0,212,255,0.06)', border: '1px solid rgba(0,212,255,0.15)', fontFamily: "'JetBrains Mono',monospace", fontSize: 12, color: 'var(--accent-blue)', wordBreak: 'break-all' }}>
              {result.data.nodeId}
            </div>
          </div>

          <div style={{ marginBottom: 20 }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>API KEY</div>
            <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
              <div style={{ flex: 1, padding: '10px 14px', borderRadius: 10, background: 'rgba(255,159,10,0.06)', border: '1px solid rgba(255,159,10,0.15)', fontFamily: "'JetBrains Mono',monospace", fontSize: 12, color: 'var(--warning)', wordBreak: 'break-all', overflowWrap: 'anywhere' }}>
                {result.data.apiKey}
              </div>
              <button
                onClick={copyApiKey}
                aria-label={copied ? 'API key copied' : 'Copy API key'}
                style={{ padding: '10px 16px', minWidth: 44, minHeight: 44, borderRadius: 10, background: copied ? 'rgba(48,209,88,0.1)' : 'rgba(0,212,255,0.08)', border: `1px solid ${copied ? 'rgba(48,209,88,0.25)' : 'rgba(0,212,255,0.2)'}`, color: copied ? 'var(--success)' : 'var(--accent-blue)', fontSize: 12, fontWeight: 700, cursor: 'pointer', whiteSpace: 'nowrap', flexShrink: 0 }}
              >
                {copied ? '✓ Copied' : 'Copy'}
              </button>
            </div>
            <div style={{ fontSize: 12, color: 'rgba(255,69,58,0.7)', marginTop: 6 }}>
              Save this API key now — it will not be shown again
            </div>
          </div>

          {result.setupCommand && (
            <div style={{ marginBottom: 20 }}>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6 }}>SETUP COMMAND</div>
              <div style={{ padding: '12px 14px', borderRadius: 10, background: 'rgba(10,14,24,0.8)', border: '1px solid rgba(255,255,255,0.08)', fontFamily: "'JetBrains Mono',monospace", fontSize: 12, color: 'var(--text-secondary)', wordBreak: 'break-all', overflowWrap: 'anywhere', lineHeight: 1.6 }}>
                {result.setupCommand}
              </div>
            </div>
          )}

          <div style={{ display: 'flex', gap: 10 }}>
            <button
              onClick={() => {
                setPageState('form');
                setForm(EMPTY_FORM);
                setResult(null);
                setErrors({});
                setTouched({});
                setCurrentStep(1);
              }}
              style={{ flex: 1, padding: '11px 0', borderRadius: 10, background: 'var(--bg-input)', border: '1px solid rgba(255,255,255,0.08)', color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer' }}
            >
              Register Another Node
            </button>
            <a
              href="/v2/nodes"
              style={{ flex: 1, padding: '11px 0', borderRadius: 10, background: 'rgba(0,212,255,0.08)', border: '1px solid rgba(0,212,255,0.2)', color: 'var(--accent-blue)', fontSize: 13, fontWeight: 700, cursor: 'pointer', textAlign: 'center', textDecoration: 'none', display: 'flex', alignItems: 'center', justifyContent: 'center' }}
            >
              View Fleet →
            </a>
          </div>
        </div>
      </div>
    );
  }

  // ── Form screen ───────────────────────────────────────────

  return (
    <div style={{ maxWidth: 660, margin: '0 auto' }}>
      {/* Header */}
      <div style={{ marginBottom: 24, opacity: 1 }}>
        <h1 style={{ fontSize: 24, fontWeight: 800, letterSpacing: '-0.04em', background: 'linear-gradient(135deg,white 60%,rgba(48,209,88,0.6))', WebkitBackgroundClip: 'text', WebkitTextFillColor: 'transparent', margin: 0 }}>
          Register Node
        </h1>
        <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>Add a new XDC node to your SkyNet fleet</p>
      </div>

      <form onSubmit={handleSubmit} noValidate>
        <div className="glass-card" style={{ padding: 24, marginBottom: 14 }}>
          <StepHeader currentStep={currentStep} />

          {/* ── Step 1: Role + Name ── */}
          {currentStep === 1 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              {/* Role */}
              <div>
                <div
                  id="role-group-label"
                  style={{ fontSize: 12, fontWeight: 600, color: 'var(--text-secondary)', marginBottom: 12, letterSpacing: '.06em' }}
                >
                  NODE ROLE <span aria-hidden="true" style={{ color: 'rgba(255,69,58,0.8)' }}>*</span>
                </div>
                <div
                  role="radiogroup"
                  aria-labelledby="role-group-label"
                  aria-describedby={touched.role && errors.role ? 'role-error' : undefined}
                  className="v2-grid-2"
                  style={{ gap: 10 }}
                >
                  {ROLES.map((r) => (
                    <button
                      key={r.value}
                      type="button"
                      role="radio"
                      aria-checked={form.role === r.value}
                      aria-label={`${r.label}: ${r.description}`}
                      onClick={() => {
                        setForm((prev) => ({ ...prev, role: r.value }));
                        setErrors((prev) => ({ ...prev, role: undefined }));
                        setTouched((prev) => ({ ...prev, role: true }));
                      }}
                      style={{
                        padding: '14px 16px',
                        borderRadius: 12,
                        background: form.role === r.value ? `${r.color}0e` : 'rgba(255,255,255,0.02)',
                        border: `1px solid ${form.role === r.value ? r.color + '35' : 'rgba(255,255,255,0.07)'}`,
                        cursor: 'pointer',
                        transition: 'all 0.2s',
                        textAlign: 'left',
                        width: '100%',
                      }}
                    >
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                        <span style={{ fontSize: 16, color: r.color }} aria-hidden="true">{r.icon}</span>
                        <span style={{ fontSize: 13, fontWeight: 700, color: form.role === r.value ? r.color : "var(--text-secondary)" }}>{r.label}</span>
                        {form.role === r.value && <span style={{ marginLeft: 'auto', fontSize: 12, color: r.color }} aria-hidden="true">✓</span>}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--text-secondary)', lineHeight: 1.4 }}>{r.description}</div>
                    </button>
                  ))}
                </div>
                {touched.role && errors.role && (
                  <div id="role-error" role="alert" aria-live="polite" style={{ fontSize: 12, color: 'var(--critical)', marginTop: 8, display: 'flex', alignItems: 'center', gap: 4 }}>
                    <span aria-hidden="true">⚠</span> {errors.role}
                  </div>
                )}
              </div>

              {/* Node Name */}
              <Field
                id="field-name"
                label="Node Name"
                required
                error={errors.name}
                touched={touched.name}
                value={form.name}
                hint={focusedField === 'name' || !form.name ? FIELD_RULES.name : undefined}
              >
                {(describedBy) => (
                  <input
                    id="field-name"
                    value={form.name}
                    onChange={(e) => handleChange('name', e.target.value)}
                    onBlur={() => handleBlur('name')}
                    onFocus={() => setFocusedField('name')}
                    placeholder="e.g. Erigon-Main-1"
                    aria-required="true"
                    aria-invalid={touched.name && !!errors.name ? 'true' : 'false'}
                    aria-describedby={describedBy || undefined}
                    style={inputStyle(!!touched.name && !!errors.name, isFieldValid('name'))}
                  />
                )}
              </Field>
            </div>
          )}

          {/* ── Step 2: Connection ── */}
          {currentStep === 2 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              <Field
                id="field-host"
                label="Host / IP Address"
                required
                error={errors.host}
                touched={touched.host}
                value={form.host}
                hint={focusedField === 'host' || !form.host ? FIELD_RULES.host : undefined}
              >
                {(describedBy) => (
                  <input
                    id="field-host"
                    value={form.host}
                    onChange={(e) => handleChange('host', e.target.value)}
                    onBlur={() => handleBlur('host')}
                    onFocus={() => setFocusedField('host')}
                    placeholder="e.g. 192.168.1.100 or node.example.com"
                    aria-required="true"
                    aria-invalid={touched.host && !!errors.host ? 'true' : 'false'}
                    aria-describedby={describedBy || undefined}
                    style={inputStyle(!!touched.host && !!errors.host, isFieldValid('host'))}
                  />
                )}
              </Field>

              <Field
                id="field-rpcUrl"
                label="RPC URL"
                required
                error={errors.rpcUrl}
                touched={touched.rpcUrl}
                value={form.rpcUrl}
                hint={focusedField === 'rpcUrl' || !form.rpcUrl ? FIELD_RULES.rpcUrl : undefined}
              >
                {(describedBy) => (
                  <input
                    id="field-rpcUrl"
                    value={form.rpcUrl}
                    onChange={(e) => handleChange('rpcUrl', e.target.value)}
                    onBlur={() => handleBlur('rpcUrl')}
                    onFocus={() => setFocusedField('rpcUrl')}
                    placeholder="e.g. http://192.168.1.100:8545"
                    aria-required="true"
                    aria-invalid={touched.rpcUrl && !!errors.rpcUrl ? 'true' : 'false'}
                    aria-describedby={describedBy || undefined}
                    style={inputStyle(!!touched.rpcUrl && !!errors.rpcUrl, isFieldValid('rpcUrl'))}
                  />
                )}
              </Field>
            </div>
          )}

          {/* ── Step 3: Contact + Config ── */}
          {currentStep === 3 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              <Field
                id="field-email"
                label="Email (for alerts)"
                error={errors.email}
                touched={touched.email}
                value={form.email}
                hint={focusedField === 'email' ? FIELD_RULES.email : undefined}
              >
                {(describedBy) => (
                  <input
                    id="field-email"
                    type="email"
                    value={form.email}
                    onChange={(e) => handleChange('email', e.target.value)}
                    onBlur={() => handleBlur('email')}
                    onFocus={() => setFocusedField('email')}
                    placeholder="ops@example.com"
                    aria-invalid={touched.email && !!errors.email ? 'true' : 'false'}
                    aria-describedby={describedBy || undefined}
                    style={inputStyle(!!touched.email && !!errors.email, isFieldValid('email'))}
                  />
                )}
              </Field>

              <div className="v2-grid-2" style={{ gap: 12 }}>
                <div>
                  <label htmlFor="v2-reg-client-type" style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6, display: 'block' }}>Client Type</label>
                  <select
                    id="v2-reg-client-type"
                    value={form.clientType}
                    onChange={(e) => setForm((prev) => ({ ...prev, clientType: e.target.value }))}
                    style={{ ...inputStyle(false, false), background: 'var(--bg-input)' }}
                  >
                    {CLIENTS.map((c) => (
                      <option key={c} value={c}>{c.charAt(0)?.toUpperCase() + c.slice(1)}</option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="v2-reg-network" style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6, display: 'block' }}>Network</label>
                  <select
                    id="v2-reg-network"
                    value={form.network}
                    onChange={(e) => setForm((prev) => ({ ...prev, network: e.target.value }))}
                    style={{ ...inputStyle(false, false), background: 'var(--bg-input)' }}
                  >
                    {NETWORKS.map((n) => (
                      <option key={n} value={n}>{n.charAt(0)?.toUpperCase() + n.slice(1)}</option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="v2-grid-2" style={{ gap: 12 }}>
                <div>
                  <label htmlFor="field-city" style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6, display: 'block' }}>City</label>
                  <input
                    id="field-city"
                    value={form.locationCity}
                    onChange={(e) => setForm((prev) => ({ ...prev, locationCity: e.target.value }))}
                    placeholder="e.g. London"
                    style={inputStyle(false, false)}
                  />
                </div>
                <div>
                  <label htmlFor="field-country" style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 6, display: 'block' }}>Country</label>
                  <input
                    id="field-country"
                    value={form.locationCountry}
                    onChange={(e) => setForm((prev) => ({ ...prev, locationCountry: e.target.value }))}
                    placeholder="e.g. UK"
                    style={inputStyle(false, false)}
                  />
                </div>
              </div>

              {/* Generic API error banner + details[] list */}
              {result && !result.success && (
                <div
                  role="alert"
                  aria-live="assertive"
                  style={{ padding: '12px 16px', borderRadius: 10, background: 'rgba(255,69,58,0.08)', border: '1px solid rgba(255,69,58,0.2)', color: 'var(--critical)', fontSize: 13 }}
                >
                  <strong>{result.error ?? 'Registration failed'}</strong>
                  {result.details && Array.isArray(result.details) && result.details.length > 0 && (
                    <ul style={{ margin: '8px 0 0', padding: '0 0 0 18px', listStyle: 'disc', display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {result.details.map((d, i) => (
                        <li key={i} style={{ fontSize: 12 }}>
                          {typeof d === 'string' ? d : d.message}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Navigation buttons */}
        <div style={{ display: 'flex', gap: 10 }}>
          {currentStep > 1 && (
            <Button
              type="button"
              variant="secondary"
              size="md"
              onClick={handleBack}
              style={{ flex: 1 }}
            >
              ← Back
            </Button>
          )}
          {currentStep < STEPS.length ? (
            <Button
              type="button"
              variant="primary"
              size="md"
              onClick={handleNext}
              style={{ flex: 1 }}
            >
              Continue →
            </Button>
          ) : (
            <Button
              type="submit"
              variant="primary"
              size="md"
              loading={submitting}
              style={{ flex: 1 }}
            >
              {submitting ? 'Registering...' : '→ Register Node'}
            </Button>
          )}
        </div>
      </form>
    </div>
  );
}
