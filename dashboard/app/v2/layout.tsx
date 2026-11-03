import DashboardLayout from '@/components/DashboardLayout';

/** Share navigation, page search, connection status and accessibility with the live workspace. */
export default function V2Layout({ children }: { children: React.ReactNode }) {
  return <DashboardLayout><div className="v2-workspace">{children}</div></DashboardLayout>;
}
