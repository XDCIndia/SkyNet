interface SectionNumberProps {
  number: number;
  className?: string;
}

/**
 * Large decorative ghost section number.
 * Positioned behind content using an absolute layout wrapper.
 */
export default function SectionNumber({ number, className = '' }: SectionNumberProps) {
  return (
    <span
      className={`sec-num ${className}`}
      aria-hidden="true"
    >
      {String(number).padStart(2, '0')}
    </span>
  );
}
