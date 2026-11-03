import './v2-workspace.css';

/** Alternative views use the root workspace and its accessible navigation. */
export default function V2Layout({ children }: { children: React.ReactNode }) {
  return <div className="v2-workspace">{children}</div>;
}
