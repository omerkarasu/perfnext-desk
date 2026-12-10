// The PerfNext Desk mark and lockup, drawn in currentColor so they follow the
// theme, and the pills that mark this as the privileged surface.
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/cn";
import { tone, type Tone } from "@/lib/tones";

export function Mark({ className, accent }: { className?: string; accent?: boolean }) {
  return (
    <svg viewBox="0 0 64 64" className={cn("size-5", className)} aria-hidden fill="none">
      <g transform="translate(5 10) scale(0.2)">
        <path fill="currentColor" d="M169.15,86.86l37.7-.53c12.08-.17,20.3-12.09,19.53-22.97-.84-11.84-10.15-20.48-22.51-20.51l-90.95-.25c-12.22-.03-22.38-8.55-29.26-17.44L64.22,0l144.59.08c20.17.01,37.86,12.5,48.06,26.84,12.61,17.7,15.24,38.85,8.75,58.58-8.42,25.62-31.52,44.13-58.69,44.21l-65.17.19,27.38-43.05Z" />
        <path fill={accent ? "var(--admin-accent)" : "#5438F4"} d="M42.79,214.04l-42.79-.02,32.14-59.29c4.07-.9,8.38-1.26,12.78-1.24l51.11.15-21.46,37.74c-6.16,12.43-17.55,20.81-31.78,22.65Z" />
        <path fill="currentColor" d="M86.52,129.85l-52.35.04c13.55-23.04,20.39-42.48,49.69-43.35l50.99.17-17.71,24.23c-7.34,10.05-17.31,17.52-30.62,18.92Z" />
      </g>
    </svg>
  );
}

export function AdminPill({ className }: { className?: string }) {
  const { t } = useTranslation();
  return (
    <span className={cn("inline-flex h-[18px] items-center rounded-sm px-1.5 text-[10.5px] font-semibold tracking-[0.02em]", tone.indigo.chip, className)}>
      {t("adminPill")}
    </span>
  );
}

export function envTone(label: string): Tone {
  const l = label.toLowerCase();
  if (/prod|live/.test(l)) return "red";
  if (/stag|preview|test|qa|beta/.test(l)) return "amber";
  if (/dev|local/.test(l)) return "green";
  return "gray";
}

export function EnvPill({ label, className }: { label: string; className?: string }) {
  const { t } = useTranslation();
  if (!label) return null;
  const tn = envTone(label);
  return (
    <span className={cn("inline-flex h-5 items-center gap-1.5 rounded-sm px-1.5 text-[11px] font-medium", tone[tn].chip, className)} title={t("thisInstance")}>
      <span className={cn("size-1.5 rounded-full", tone[tn].solid)} aria-hidden />
      {label}
    </span>
  );
}

export function Lockup({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 530 88" className={cn("h-6 w-auto", className)} role="img" aria-label="PerfNext Desk" fill="none">
      <g transform="translate(0 12) scale(0.3)">
        <path fill="currentColor" d="M169.15,86.86l37.7-.53c12.08-.17,20.3-12.09,19.53-22.97-.84-11.84-10.15-20.48-22.51-20.51l-90.95-.25c-12.22-.03-22.38-8.55-29.26-17.44L64.22,0l144.59.08c20.17.01,37.86,12.5,48.06,26.84,12.61,17.7,15.24,38.85,8.75,58.58-8.42,25.62-31.52,44.13-58.69,44.21l-65.17.19,27.38-43.05Z" />
        <path fill="#5438F4" d="M42.79,214.04l-42.79-.02,32.14-59.29c4.07-.9,8.38-1.26,12.78-1.24l51.11.15-21.46,37.74c-6.16,12.43-17.55,20.81-31.78,22.65Z" />
        <path fill="currentColor" d="M86.52,129.85l-52.35.04c13.55-23.04,20.39-42.48,49.69-43.35l50.99.17-17.71,24.23c-7.34,10.05-17.31,17.52-30.62,18.92Z" />
      </g>
      <text
        x="102"
        y="65"
        fill="currentColor"
        fontFamily="system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif"
        fontSize="62"
        fontWeight="700"
        letterSpacing="-1.8"
      >
        PerfNext Desk
      </text>
    </svg>
  );
}
