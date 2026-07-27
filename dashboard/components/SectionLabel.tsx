interface SectionLabelProps {
  label: string;
  className?: string;
}

/**
 * Monospace code-comment section label.
 * Renders as `// label` using the existing `.section-label` utility.
 */
export default function SectionLabel({ label, className = '' }: SectionLabelProps) {
  return <span className={`section-label ${className}`}>{label}</span>;
}
