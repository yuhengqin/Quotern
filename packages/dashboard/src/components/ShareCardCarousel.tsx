import type { DashboardUsageSummary } from '../lib/dashboard-model.ts';
import { Button } from '@heroui/react';
import { Tooltip } from '@/components/Tooltip';
import { ChevronLeft, ChevronRight, Crop, ImagePlus, Trash2 } from 'lucide-react';
import { useTranslation } from 'quotern-i18n/react';
import {
  type CSSProperties,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { ShareCardArtwork, type SharePosterDetails, type ShareCardTheme } from './SharePosterArtwork';
import { shareDimensions, type ShareAspect, type ShareCostEvidence } from '../lib/share-presentation';

export const SHARE_CARD_COLORS = ['#100b35', '#f8f5ee'] as const;

type SlideDirection = -1 | 1;

function getCardSurfaceStyle(color: string, backgroundImage?: string): CSSProperties {
  return {
    backgroundColor: color,
    backgroundImage: backgroundImage ? `url("${backgroundImage}")` : undefined,
    backgroundSize: 'cover', backgroundPosition: 'center',
  };
}

function getPreviewPosition(relativeIndex: number) {
  if (relativeIndex === 0) return { offset: 0, rotation: 0, opacity: 0, zIndex: 0 };
  const distance = Math.abs(relativeIndex);
  return {
    offset: relativeIndex * 38,
    rotation: relativeIndex * 3,
    opacity: Math.max(0.5, 0.88 - 0.16 * (distance - 1)),
    zIndex: Math.max(1, 5 - distance),
  };
}

function getCardTransform(offset = 0, rotation = 0, scale = 1) {
  return `translate(calc(-50% + ${offset}px), -50%) rotate(${rotation}deg) scale(${scale})`;
}

export { ShareCardArtwork } from './SharePosterArtwork';

function ShareCard({
  aspect,
  costEvidence,
  theme,
  backgroundImage,
  avatarUrl,
  color,
  details,
  rangeLabel,
  slideDirection,
  style,
  summary,
  userName,
  variantId,
}: {
  theme: ShareCardTheme;
  aspect?: ShareAspect;
  costEvidence?: ShareCostEvidence | null;
  backgroundImage?: string;
  avatarUrl?: string;
  color: string;
  details?: SharePosterDetails;
  rangeLabel?: string;
  slideDirection?: SlideDirection | null;
  style: CSSProperties;
  summary: DashboardUsageSummary | null;
  userName?: string;
  variantId: string;
}) {
  const previewRef = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(1);
  const dimensions = shareDimensions(aspect);
  useLayoutEffect(() => {
    const node = previewRef.current;
    if (!node) return;
    const resize = () => setScale(Number.parseFloat(getComputedStyle(node).width) / dimensions.width);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, [dimensions.width]);
  const motionClass = slideDirection === 1 ? 'share-card-face--next' : slideDirection === -1 ? 'share-card-face--prev' : '';
  return (
    <div
      ref={previewRef}
      className="absolute left-1/2 top-1/2 h-full w-full"
      style={style}
    >
      <div className={`share-card-face pointer-events-none h-full ${motionClass}`} key={variantId}>
        <div style={{ width: dimensions.width, height: dimensions.height, borderRadius: 16, overflow: 'hidden', backgroundColor: color, transform: `scale(${scale})`, transformOrigin: 'top left' }}>
          <ShareCardArtwork
            aspect={aspect}
            costEvidence={costEvidence}
            avatarUrl={avatarUrl}
            details={details}
            theme={theme}
            backgroundImage={backgroundImage}
            rangeLabel={rangeLabel}
            summary={summary}
            userName={userName}
          />
        </div>
      </div>
    </div>
  );
}

export interface ShareCardVariant {
  id: string;
  color: string;
  label: string;
  theme: ShareCardTheme;
  backgroundImage?: string;
}
export const SHARE_CARD_VARIANTS: ShareCardVariant[] = SHARE_CARD_COLORS.map((color, index) => ({ id: index === 0 ? 'neon' : 'editorial', color, label: index === 0 ? 'neon' : 'editorial', theme: index === 0 ? 'neon' : 'editorial' }));

export function getShareCardVariant(index: number, variants = SHARE_CARD_VARIANTS) {
  const normalizedIndex = Math.max(0, Math.min(index, variants.length - 1));
  return variants[normalizedIndex] ?? SHARE_CARD_VARIANTS[0];
}

export function ShareCardCarousel({
  aspect,
  costEvidence,
  variants = SHARE_CARD_VARIANTS,
  disabled = false,
  reservedHeight = 128,
  activeIndex,
  avatarUrl,
  details,
  onActiveIndexChange,
  onAddBackground,
  onAdjustBackground,
  onDeleteBackground,
  addBackgroundDisabled = false,
  replaceBackground = false,
  rangeLabel,
  summary,
  userName,
}: {
  variants?: ShareCardVariant[];
  aspect?: ShareAspect;
  costEvidence?: ShareCostEvidence | null;
  disabled?: boolean;
  reservedHeight?: number;
  activeIndex: number;
  avatarUrl?: string;
  details?: SharePosterDetails;
  onActiveIndexChange: (index: number) => void;
  onAddBackground?: () => void;
  onAdjustBackground?: () => void;
  onDeleteBackground?: () => void;
  addBackgroundDisabled?: boolean;
  replaceBackground?: boolean;
  rangeLabel?: string;
  summary: DashboardUsageSummary | null;
  userName?: string;
}) {
  const { t } = useTranslation();
  const currentIndex = Math.max(0, Math.min(activeIndex, variants.length - 1));
  const dimensions = shareDimensions(aspect);
  const aspectRatio = dimensions.width / dimensions.height;

  const previousRef = useRef<HTMLButtonElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const returnDirection = useRef<SlideDirection | null>(null);
  const [slideDirection, setSlideDirection] = useState<SlideDirection | null>(null);
  const [suppressAddTooltip, setSuppressAddTooltip] = useState(false);
  useLayoutEffect(() => {
    if (returnDirection.current === -1) previousRef.current?.focus({ preventScroll: true });
    if (returnDirection.current === 1) nextRef.current?.focus({ preventScroll: true });
    returnDirection.current = null;
  }, [currentIndex]);

  const move = (direction: SlideDirection) => {
    if (disabled) return;

    const toIndex = currentIndex + direction;
    if (toIndex < 0 || toIndex >= variants.length) return;

    setSlideDirection(direction);
    setSuppressAddTooltip(direction === 1 && toIndex === variants.length - 1);
    if (toIndex === 0 && document.activeElement === previousRef.current) returnDirection.current = 1;
    if (toIndex === variants.length - 1 && document.activeElement === nextRef.current) returnDirection.current = -1;
    onActiveIndexChange(toIndex);
  };

  const activeVariant = getShareCardVariant(currentIndex, variants);

  return (
    <section className="flex w-full flex-col items-center gap-3 overflow-x-clip py-2" aria-label={t('share.cardSelection')}>
      <div className="grid w-full max-w-170 grid-cols-[2.75rem_minmax(0,1fr)_2.75rem] items-center gap-1 px-1 sm:gap-6">
        <Button
          ref={previousRef}
          aria-label={t('share.previousCard')}
          className="pressable-control z-20 justify-self-center rounded-full"
          isDisabled={disabled || currentIndex === 0}
          isIconOnly
          onPress={() => move(-1)}
          variant="tertiary"
        >
          <ChevronLeft className="size-5" />
        </Button>

        <div
          className="group/preview relative w-full min-w-0 justify-self-center"
          // Reserve vertical space for dialog controls and export actions.
          style={{ aspectRatio, maxWidth: `min(360px, max(150px, calc((90dvh - ${reservedHeight}px) * ${aspectRatio})))` }}
        >
          {variants.map((variant, cardIndex) => {
            const position = getPreviewPosition(cardIndex - currentIndex);

            return (
              <div
                aria-hidden="true"
                className="share-card-stack absolute left-1/2 top-1/2 h-[92%] rounded-[28px]"
                key={variant.id}
                style={{
                  ...getCardSurfaceStyle(variant.color, variant.backgroundImage),
                  aspectRatio,
                  opacity: position.opacity,
                  transform: getCardTransform(position.offset, position.rotation),
                  zIndex: position.zIndex,
                }}
              />
            );
          })}

          <ShareCard
            aspect={aspect} costEvidence={costEvidence}
            avatarUrl={avatarUrl}
            details={details}
            color={activeVariant.color}
            theme={activeVariant.theme}
            backgroundImage={activeVariant.backgroundImage}
            rangeLabel={rangeLabel}
            slideDirection={slideDirection}
            style={{
              opacity: 1,
              transform: getCardTransform(),
              zIndex: 10,
            }}
            summary={summary}
            userName={userName}
            variantId={activeVariant.id}
          />
          {activeVariant.theme === 'custom' && (
            <div className="absolute right-2 top-2 z-30 flex gap-1 transition-opacity [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-hover/preview:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-focus-within/preview:opacity-100">
              {onAdjustBackground && <button type="button" aria-label={t('share.adjustBackground')} title={t('share.adjustBackground')} disabled={disabled} onClick={onAdjustBackground}
                className="pressable-control flex size-11 items-center justify-center rounded-full border border-white/20 bg-black/45 text-white shadow-sm backdrop-blur-sm hover:bg-black/65 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-50 [@media(hover:hover)_and_(pointer:fine)]:size-8">
                <Crop aria-hidden="true" className="size-4" />
              </button>}
              {onDeleteBackground && <button type="button" aria-label={t('share.deleteBackground')} title={t('share.deleteBackground')} disabled={disabled} onClick={onDeleteBackground}
                className="pressable-control flex size-11 items-center justify-center rounded-full border border-white/20 bg-black/45 text-white shadow-sm backdrop-blur-sm hover:bg-black/65 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:opacity-50 [@media(hover:hover)_and_(pointer:fine)]:size-8">
                <Trash2 aria-hidden="true" className="size-4" />
              </button>}
            </div>
          )}
        </div>

        {currentIndex === variants.length - 1 && onAddBackground ? (
          <Tooltip delay={100} closeDelay={80} isDisabled={suppressAddTooltip}>
            <Button aria-label={t(replaceBackground ? 'share.replaceBackground' : 'share.addBackground')} variant="tertiary" isIconOnly
              className="pressable-control z-20 justify-self-center rounded-full"
              isDisabled={disabled || addBackgroundDisabled}
              onPointerLeave={() => setSuppressAddTooltip(false)}
              onFocus={() => setSuppressAddTooltip(false)}
              onPress={onAddBackground}>
              <ImagePlus aria-hidden="true" className="size-5" />
            </Button>
            <Tooltip.Content placement="top"><p>{t(replaceBackground ? 'share.replaceBackground' : 'share.addBackground')}</p></Tooltip.Content>
          </Tooltip>
        ) : <Button
          ref={nextRef}
          aria-label={t('share.nextCard')}
          className="pressable-control z-20 justify-self-center rounded-full"
          isDisabled={disabled || currentIndex === variants.length - 1}
          isIconOnly
          onPress={() => move(1)}
          variant="tertiary"
        >
          <ChevronRight className="size-5" />
        </Button>}
      </div>
    </section>
  );
}
