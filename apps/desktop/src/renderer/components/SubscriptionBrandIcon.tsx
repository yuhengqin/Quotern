import Antigravity from '@lobehub/icons/es/Antigravity';
import Claude from '@lobehub/icons/es/Claude';
import CodeBuddy from '@lobehub/icons/es/CodeBuddy';
import Codex from '@lobehub/icons/es/Codex';
import Cursor from '@lobehub/icons/es/Cursor';
import DeepSeek from '@lobehub/icons/es/DeepSeek';
import Gemini from '@lobehub/icons/es/Gemini';
import GithubCopilot from '@lobehub/icons/es/GithubCopilot';
import Grok from '@lobehub/icons/es/Grok';
import Kimi from '@lobehub/icons/es/Kimi';
import Minimax from '@lobehub/icons/es/Minimax';
import OpenCode from '@lobehub/icons/es/OpenCode';
import Qoder from '@lobehub/icons/es/Qoder';
import Trae from '@lobehub/icons/es/Trae';
import ZAI from '@lobehub/icons/es/ZAI';
import museIcon from '@/assets/brand-logos/muse.svg';
import workBuddyIcon from '@/assets/brand-logos/workbuddy.svg';

export type SubscriptionBrand =
  | 'antigravity' | 'claude' | 'codebuddy' | 'codex' | 'copilot' | 'cursor' | 'deepseek'
  | 'gemini' | 'grok' | 'grokbot' | 'kimi' | 'minimax' | 'muse' | 'opencode' | 'qoder'
  | 'trae' | 'trae-global' | 'trae-cn' | 'workbuddy' | 'zcode';

const iconClassName = 'size-6 shrink-0';
const monoIconClassName = `${iconClassName} text-foreground`;

/** Fixed-size LobeHub brand mark; mono variants inherit the active theme. */
export function SubscriptionBrandIcon({ brand }: { brand: SubscriptionBrand }) {
  switch (brand) {
    case 'antigravity': return <Antigravity.Color aria-hidden className={iconClassName} size={24} />;
    case 'claude': return <Claude.Color aria-hidden className={iconClassName} size={24} />;
    case 'codebuddy': return <CodeBuddy.Color aria-hidden className={iconClassName} size={24} />;
    case 'codex': return <Codex.Color aria-hidden className={iconClassName} size={24} />;
    case 'copilot': return <GithubCopilot aria-hidden className={monoIconClassName} size={24} />;
    case 'cursor': return <Cursor aria-hidden className={monoIconClassName} size={24} />;
    case 'deepseek': return <DeepSeek.Color aria-hidden className={iconClassName} size={24} />;
    case 'gemini': return <Gemini.Color aria-hidden className={iconClassName} size={24} />;
    case 'grok':
    case 'grokbot':
      return <Grok aria-hidden className={monoIconClassName} size={24} />;
    case 'kimi': return <Kimi aria-hidden className={monoIconClassName} size={24} />;
    case 'minimax': return <Minimax.Color aria-hidden className={iconClassName} size={24} />;
    case 'muse':
      return (
        <img
          alt=""
          aria-hidden
          className={`${iconClassName} object-contain dark:invert`}
          height={24}
          src={museIcon}
          width={24}
        />
      );
    case 'opencode': return <OpenCode aria-hidden className={monoIconClassName} size={24} />;
    case 'qoder': return <Qoder.Color aria-hidden className={iconClassName} size={24} />;
    case 'trae':
    case 'trae-global':
    case 'trae-cn':
      return <Trae.Color aria-hidden className={iconClassName} size={24} />;
    case 'workbuddy':
      return (
        <img
          alt=""
          aria-hidden
          className={`${iconClassName} object-contain`}
          height={24}
          src={workBuddyIcon}
          width={24}
        />
      );
    case 'zcode': return <ZAI aria-hidden className={monoIconClassName} size={24} />;
  }
}
