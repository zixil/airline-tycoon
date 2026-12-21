import { memo } from 'react';
import { DEFAULT_STATIC_GLOBE_STARS, GLOBE_SPACE_BACKGROUND_HEX } from './starfield.js';

export interface GlobeStarfieldBackdropProps {
  readonly visible: boolean;
}

/**
 * Static `#080808` deep-charcoal starfield backdrop rendered strictly behind the 3D Globe
 * projection (`UI_DESIGN_v0.2.2.md` §4.3 & `P1-2`). Hidden cleanly in Mercator mode and uses
 * zero CSS animations or `requestAnimationFrame` loops so idle map `frameCount` remains flat.
 */
export const GlobeStarfieldBackdrop = memo(function GlobeStarfieldBackdrop({
  visible,
}: GlobeStarfieldBackdropProps) {
  if (!visible) {
    return null;
  }

  return (
    <div
      data-testid="globe-starfield-backdrop"
      data-projection="globe"
      aria-hidden="true"
      style={{
        position: 'absolute',
        inset: 0,
        zIndex: 0,
        pointerEvents: 'none',
        backgroundColor: GLOBE_SPACE_BACKGROUND_HEX,
        overflow: 'hidden',
      }}
    >
      <svg
        viewBox="0 0 1000 1000"
        preserveAspectRatio="xMidYMid slice"
        width="100%"
        height="100%"
        focusable="false"
        style={{ display: 'block', width: '100%', height: '100%' }}
      >
        {DEFAULT_STATIC_GLOBE_STARS.map((star) => (
          <circle
            key={star.id}
            cx={star.cx}
            cy={star.cy}
            r={star.r}
            fill={star.fill}
            fillOpacity={star.opacity}
          />
        ))}
      </svg>
    </div>
  );
});
