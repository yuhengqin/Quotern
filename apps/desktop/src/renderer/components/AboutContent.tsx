import { Link } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import { ProviderIcon } from '@/components/ProviderIcon';
import {
  APP_DISPLAY_NAME,
  SUPPORTED_TOOLS,
  appVersion,
  formatSupportedTool,
} from '../../../../../packages/dashboard/src/lib/about';

const FEEDBACK_URL = 'https://github.com/yuhengqin/Quotern/issues/new';
const GITHUB_REPO_URL = 'https://github.com/yuhengqin/Quotern';
const BRAND_GLYPH_COLOR: Record<string, string> = {
  dsh: '#4D6BFE',
  mimo: '#FF6900',
  zed: '#1348DC',
};

/** About body — version, repository, feedback, and supported tools. */
export function AboutContent() {
  const { t } = useTranslation();
  const version = appVersion();

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-baseline gap-x-4 gap-y-2">
        <p className="text-sm text-foreground/70">
          {APP_DISPLAY_NAME}{' '}
          <span className="font-mono text-foreground/90">v{version}</span>
        </p>
        <Link
          className="w-fit text-sm text-accent no-underline hover:no-underline"
          href={GITHUB_REPO_URL}
          rel="noopener noreferrer"
          target="_blank"
          onClick={(event) => {
            event.preventDefault();
            void window.tud.openExternal(GITHUB_REPO_URL);
          }}
        >
          {t('shell.githubRepository')}
          <Link.Icon />
        </Link>
        <Link
          className="w-fit text-sm text-accent no-underline hover:no-underline"
          href={FEEDBACK_URL}
          rel="noopener noreferrer"
          target="_blank"
          onClick={(event) => {
            event.preventDefault();
            void window.tud.openExternal(FEEDBACK_URL);
          }}
        >
          {t('about.submitFeedback')}
          <Link.Icon />
        </Link>
      </div>

      <section className="space-y-2">
        <h3 className="text-sm font-medium text-foreground">{t('about.supportedAgents')}</h3>
        <ul className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          {SUPPORTED_TOOLS.map((tool) => (
            <li
              key={tool.source}
              className="flex items-center gap-2 rounded-lg bg-black/3 px-2.5 py-1.5 text-sm text-foreground/80 dark:bg-white/5"
            >
              <ProviderIcon color={BRAND_GLYPH_COLOR[tool.source]} provider={tool.source} size={18} />
              <span className="min-w-0 leading-snug">
                {formatSupportedTool(tool)}
              </span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
