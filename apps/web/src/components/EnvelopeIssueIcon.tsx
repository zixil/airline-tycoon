import { useTranslation } from 'react-i18next';
import type { SupportedLocale } from '../i18n/index.js';
import {
  formatEnvelopeIssueCopy,
  resolveIssueAviationIconCategory,
} from '../screens/envelopeIssueCopy.js';
import type { LegCompatibilityIssue } from '../screens/scheduleHelpers.js';
import { AviationStatusIcon } from './AviationStatusIcon.js';

export interface EnvelopeIssueIconProps {
  readonly issue: LegCompatibilityIssue;
  readonly locale: SupportedLocale;
  readonly testId?: string | undefined;
  readonly size?: number | undefined;
}

/**
 * Renders the exact aviation SVG icon category (`high_plateau`, `out_of_range`, `runway_short`,
 * `weight_limit`) in amber (`capped` for payload-capped compatibility) or red (`blocked` for hard
 * incompatibility), backed by a viewport-portaled plain-language hover/focus tooltip.
 */
export function EnvelopeIssueIcon({ issue, locale, testId, size = 14 }: EnvelopeIssueIconProps) {
  const { t } = useTranslation('common');
  const isWarning = issue.severity === 'warning';
  const copy = formatEnvelopeIssueCopy(issue, t, locale);
  const category = resolveIssueAviationIconCategory(issue);

  return (
    <AviationStatusIcon
      category={category}
      variant={isWarning ? 'capped' : 'blocked'}
      title={copy.title}
      detail={copy.detail}
      size={size}
      testId={testId}
      tooltipTestId="envelope-issue-tooltip"
      dataIssueKind={issue.kind}
      dataIssueSeverity={isWarning ? 'warning' : 'error'}
    />
  );
}
