import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { AccessibilityInfo, I18nManager } from "react-native";
import { cancelAnimation, Easing, ReduceMotion, useAnimatedStyle, useSharedValue, withTiming } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";

export function useReducedMotion() {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    let pending = true;
    const subscription = AccessibilityInfo.addEventListener("reduceMotionChanged", (value) => {
      pending = false;
      setReduced(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then((value) => {
      if (pending) setReduced(value);
    });
    return () => {
      pending = false;
      subscription.remove();
    };
  }, []);
  return reduced;
}

// Navigation owns the destination. Keep the outgoing layer just for painting.
// Restarting timing on the same shared value preserves its position on reversal.
export function useChatLayer(destination: boolean, geometry: string, reduced: boolean, width: number) {
  const [retained, retain] = useState(destination);
  const progress = useSharedValue(destination ? 1 : 0);
  const previous = useRef({ destination, geometry, reduced });
  useLayoutEffect(() => {
    const last = previous.current;
    previous.current = { destination, geometry, reduced };
    const toValue = destination ? 1 : 0;
    if (geometry !== last.geometry || reduced !== last.reduced || destination === last.destination) {
      progress.value = toValue;
      retain(destination);
      return;
    }
    if (destination) retain(true);
    let current = true;
    const finish = () => {
      if (!current) return;
      retain(destination);
    };
    progress.value = withTiming(toValue, {
      duration: reduced ? 120 : toValue ? 300 : 250,
      easing: Easing.out(Easing.cubic),
      // The preference already selects a short fade instead of a slide.
      reduceMotion: ReduceMotion.Never,
    }, (finished) => {
      if (finished) scheduleOnRN(finish);
    });
    return () => {
      current = false;
      cancelAnimation(progress);
    };
  }, [destination, geometry, progress, reduced]);

  const rtl = I18nManager.isRTL;
  const style = useAnimatedStyle(() => reduced
    ? { opacity: progress.value, transform: [{ translateX: 0 }] }
    : { opacity: 1, transform: [{ translateX: (rtl ? -width : width) * (1 - progress.value) }] });
  return { value: destination || retained, style };
}
