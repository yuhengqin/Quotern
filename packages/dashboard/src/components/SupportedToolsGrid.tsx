import { useState } from 'react';
import { ChevronDown } from '@gravity-ui/icons';
import { Button } from '@heroui/react';
import { useTranslation } from 'quotern-i18n/react';
import { ProviderIcon } from '@/components/ProviderIcon';
import {
  SUPPORTED_TOOLS,
  formatSupportedTool,
  type SupportedToolLine,
} from '../lib/about';
import { cn } from '../lib/utils';

const BRAND_GLYPH_COLOR: Record<string, string> = {
  dsh: '#4D6BFE',
  mimo: '#FF6900',
  zed: '#1348DC',
};

export function SupportedToolsGrid({
  className,
  collapsible = false,
}: {
  className?: string;
  collapsible?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const showAll = !collapsible || expanded;

  return (
    <div className="flex flex-col items-stretch">
      <ToolsList className={className} tools={showAll ? SUPPORTED_TOOLS : SUPPORTED_TOOLS.slice(0, 6)} />
      {collapsible ? (
        <Button
          aria-expanded={expanded}
          className="mt-4 self-center"
          onPress={() => setExpanded((open) => !open)}
          size="sm"
          variant="tertiary"
        >
          {expanded
            ? t('install.collapseTools')
            : t('install.showAllTools', {
                total: new Intl.NumberFormat(i18n.resolvedLanguage ?? i18n.language).format(SUPPORTED_TOOLS.length),
              })}
          <ChevronDown
            aria-hidden="true"
            className={cn(
              'size-3.5 transition-transform duration-200 motion-reduce:transition-none',
              expanded && 'rotate-180',
            )}
          />
        </Button>
      ) : null}
    </div>
  );
}

function ToolsList({
  className,
  tools,
}: {
  className?: string;
  tools: readonly SupportedToolLine[];
}) {
  return (
    <ul
      className={cn(
        'grid grid-cols-1 gap-1.5 sm:grid-cols-2',
        'panel-arrival',
        className,
      )}
    >
      {tools.map((tool) => (
        <li
          key={tool.source}
          className="flex items-center gap-2 rounded-lg bg-black/3 px-2.5 py-1.5 text-sm text-foreground/80 dark:bg-white/5"
        >
          <SupportedToolIcon source={tool.source} />
          <span className="min-w-0 leading-snug">
            {formatSupportedTool(tool)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function SupportedToolIcon({ source }: { source: string }) {
  const glyph = BRAND_GLYPH_COLOR[source];
  if (glyph) {
    return <ProviderIcon color={glyph} provider={source} size={18} />;
  }

  return <ProviderIcon provider={source} size={18} />;
}
