import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
// @ts-expect-error js-yaml ships no types here (transitive dep, test-only)
import yaml from 'js-yaml';

const root = path.resolve(__dirname, '../../..');
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8');

describe('Prometheus rule library (#1145)', () => {
  const rules = yaml.load(read('monitoring/rules/skynet.rules.yml')) as any;
  const alerts: { alert: string; expr: string; labels: { severity: string } }[] = rules.groups.flatMap(
    (g: { rules: never[] }) => g.rules,
  );
  const tests = yaml.load(read('monitoring/rules/skynet.rules.test.yml')) as any;

  it('has six alerts, each with a unit test', () => {
    expect(alerts).toHaveLength(6);
    const tested = new Set(tests.tests.flatMap((t: { alert_rule_test: { alertname: string }[] }) => t.alert_rule_test.map((a) => a.alertname)));
    for (const a of alerts) expect(tested.has(a.alert)).toBe(true);
  });

  it('uses only series exported by lib/metrics.ts', () => {
    const metrics = read('dashboard/lib/metrics.ts');
    for (const a of alerts) for (const s of a.expr.match(/skynet_[a-z_]+/g) ?? []) expect(metrics).toContain(`'${s}'`);
  });

  it('keeps the Helm chart copy identical', () => {
    expect(yaml.load(read('deploy/helm/skynet/files/skynet.rules.yml'))).toEqual(rules);
  });

  it('alertmanager example routes by severity, sends resolved, has no inline secrets', () => {
    const txt = read('monitoring/alertmanager.example.yml');
    const am = yaml.load(txt) as any;
    expect(JSON.stringify(am.route)).toContain('severity');
    expect(txt.match(/send_resolved: true/g)).toHaveLength(3);
    expect(txt).not.toMatch(/(api_url|bot_token|routing_key|service_key):/);
  });
});
