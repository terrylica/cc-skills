// OUT zone mute and level fixtures. See test_output_volume.h for scope.
#import "test_output_volume.h"
#import "../Sources/core/OutputVolumeControl.h"
#include <math.h>

#define CHECK(cond, fmt, ...)                                                  \
    do {                                                                       \
        if (!(cond)) {                                                         \
            failures++;                                                        \
            NSLog(@"FAIL %s:%d " fmt, __func__, __LINE__, ##__VA_ARGS__);      \
        }                                                                      \
    } while (0)

static BOOL near(float a, float b) { return fabsf(a - b) < 1e-5f; }

void test_output_level_snaps_to_key_grid(void) {
    const float k = FCOutputKeyStep;
    CHECK(near(k, 0.0625f), "key step %f", k);
    // On the grid: one step either way (0.375 is the owner's 38 on 2026-11-29).
    CHECK(near(FCSnapOutputLevel(0.375f, k, +1), 0.4375f), "up from 0.375");
    CHECK(near(FCSnapOutputLevel(0.375f, k, -1), 0.3125f), "down from 0.375");
    // Off the grid: land on the next grid point in that direction, never past it.
    CHECK(near(FCSnapOutputLevel(0.06f, k, +1), 0.0625f), "up from 0.06 lands on 1/16");
    CHECK(near(FCSnapOutputLevel(0.06f, k, -1), 0.0f), "down from 0.06 lands on 0");
    CHECK(near(FCSnapOutputLevel(0.06f, 0.05f, +1), 0.10f), "AudioBarStep 5: up from 0.06");
    CHECK(near(FCSnapOutputLevel(0.06f, 0.05f, -1), 0.05f), "AudioBarStep 5: down from 0.06");
    // Float noise from the HAL (0.0700000003) must not skip a grid point.
    CHECK(near(FCSnapOutputLevel(0.0700001f, 0.05f, -1), 0.05f), "noise below");
    CHECK(near(FCSnapOutputLevel(0.0999999f, 0.05f, +1), 0.15f), "noise above");
    // Ends clamp.
    CHECK(near(FCSnapOutputLevel(1.0f, k, +1), 1.0f), "top clamps");
    CHECK(near(FCSnapOutputLevel(0.0f, k, -1), 0.0f), "bottom clamps");
    CHECK(near(FCSnapOutputLevel(0.98f, k, +1), 1.0f), "near top clamps to 1");
}

void test_output_plan_toggle_mute(void) {
    FCOutputPlan p;
    CHECK(FCPlanOutputAction(0.375f, 0, FCOutputActionToggleMute, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && p.writeMute && p.muted && !p.writeLevel, "unmuted -> mute, level untouched");
    CHECK(FCPlanOutputAction(0.375f, 1, FCOutputActionToggleMute, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && p.writeMute && !p.muted && !p.writeLevel, "muted -> unmute, level untouched");
    CHECK(FCPlanOutputAction(0.375f, -1, FCOutputActionToggleMute, FCOutputKeyStep, &p) == FCOutputOutcomeNoMuteControl
          && !p.writeMute && !p.writeLevel, "no mute control -> nothing written");
    // A sink with mute but no volume (some HDMI) can still be muted.
    CHECK(FCPlanOutputAction(-1.0f, 0, FCOutputActionToggleMute, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && p.writeMute && p.muted, "mute works without a volume control");
}

void test_output_plan_plus_on_muted_only_unmutes(void) {
    FCOutputPlan p;
    CHECK(FCPlanOutputAction(0.375f, 1, FCOutputActionStepUp, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && p.writeMute && !p.muted && !p.writeLevel, "+ on muted: unmute at the same level");
    CHECK(FCPlanOutputAction(-1.0f, 1, FCOutputActionStepUp, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && p.writeMute && !p.muted, "+ on muted, no volume control: still unmutes");
    CHECK(FCPlanOutputAction(0.375f, 1, FCOutputActionFineUp, FCOutputKeyStep, &p) == FCOutputOutcomeNoChange
          && !p.writeMute && !p.writeLevel, "scroll up on muted: nothing");
    CHECK(FCPlanOutputAction(0.375f, 1, FCOutputActionStepDown, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && p.writeLevel && near(p.level, 0.3125f) && !p.writeMute, "- on muted: lowers, stays muted");
    CHECK(FCPlanOutputAction(0.375f, 1, FCOutputActionFineDown, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && p.writeLevel && near(p.level, 0.359375f) && !p.writeMute, "scroll down on muted: lowers 1/64, stays muted");
}

void test_output_plan_steps_and_ends(void) {
    FCOutputPlan p;
    CHECK(FCPlanOutputAction(0.375f, 0, FCOutputActionStepUp, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && p.writeLevel && near(p.level, 0.4375f) && !p.writeMute, "+ one key step");
    CHECK(FCPlanOutputAction(0.375f, 0, FCOutputActionFineUp, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && near(p.level, 0.390625f), "scroll up one fine step (1/64)");
    CHECK(FCPlanOutputAction(1.0f, 0, FCOutputActionStepUp, FCOutputKeyStep, &p) == FCOutputOutcomeNoChange
          && !p.writeLevel, "+ at the top: nothing");
    CHECK(FCPlanOutputAction(0.0f, 0, FCOutputActionStepDown, FCOutputKeyStep, &p) == FCOutputOutcomeNoChange
          && !p.writeLevel, "- at the bottom: nothing");
    CHECK(FCPlanOutputAction(-1.0f, 0, FCOutputActionStepUp, FCOutputKeyStep, &p) == FCOutputOutcomeNoVolumeControl
          && !p.writeLevel && !p.writeMute, "+ without a volume control");
    CHECK(FCPlanOutputAction(-1.0f, 0, FCOutputActionStepDown, FCOutputKeyStep, &p) == FCOutputOutcomeNoVolumeControl,
          "- without a volume control");
    // A mute state of -1 (no control) never blocks a level change.
    CHECK(FCPlanOutputAction(0.5f, -1, FCOutputActionStepDown, FCOutputKeyStep, &p) == FCOutputOutcomeApplied
          && near(p.level, 0.4375f) && !p.writeMute, "- with no mute control");
}

// The safety rules over every level (0.001 grid), mute state and action, at the key step and an
// AudioBarStep of 5: a raise happens only on + or scroll-up of an unmuted output and is at most
// one step; an unmute happens only on the toggle or + ; nothing else is ever written.
void test_output_plan_safety_sweep(void) {
    const float steps[2] = { FCOutputKeyStep, 0.05f };
    const FCOutputAction actions[5] = { FCOutputActionToggleMute, FCOutputActionStepUp, FCOutputActionStepDown,
                                        FCOutputActionFineUp, FCOutputActionFineDown };
    int bad = 0;
    for (int si = 0; si < 2; si++)
    for (int li = -1; li <= 1000; li++) {
        float level = li < 0 ? -1.0f : li / 1000.0f;
        for (int mute = -1; mute <= 1; mute++)
        for (int ai = 0; ai < 5; ai++) {
            FCOutputAction a = actions[ai];
            FCOutputPlan p;
            FCOutputOutcome o = FCPlanOutputAction(level, mute, a, steps[si], &p);
            BOOL isRaise = (a == FCOutputActionStepUp || a == FCOutputActionFineUp);
            float maxStep = (a == FCOutputActionFineUp) ? FCOutputFineStep : steps[si];
            if (p.writeLevel && p.level > level) {
                if (!isRaise || mute == 1 || p.level - level > maxStep + 1e-4f) bad++;
            }
            if (p.writeLevel && (p.level < 0.0f || p.level > 1.0f)) bad++;
            if (p.writeMute && !p.muted) {   // an unmute
                if (!(a == FCOutputActionToggleMute || a == FCOutputActionStepUp) || mute != 1) bad++;
            }
            if (p.writeMute && p.muted && a != FCOutputActionToggleMute) bad++;   // only the toggle mutes
            if (p.writeLevel && p.writeMute) bad++;                               // one change per click
            if (o == FCOutputOutcomeApplied && !p.writeLevel && !p.writeMute) bad++;
            if (o != FCOutputOutcomeApplied && (p.writeLevel || p.writeMute)) bad++;
        }
    }
    CHECK(bad == 0, "%d plans broke a safety rule", bad);
}

void test_audio_zone_hit_map(void) {
    // A zone laid out as FCAudioZoneView does: prefix ends at 30, − 100..114, level 114..144, + 144..
    const CGFloat pre = 30, mn = 100, lv = 114, lvEnd = 144, pl = 144;
    CHECK(FCAudioZoneHitAt(NO, 10, YES, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitToggleMute, "OUT prefix toggles");
    CHECK(FCAudioZoneHitAt(NO, 120, YES, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitToggleMute, "OUT level top toggles");
    CHECK(FCAudioZoneHitAt(NO, 120, NO, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitToggleMute, "OUT level bottom toggles");
    CHECK(FCAudioZoneHitAt(NO, 60, YES, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitCycleDevice, "OUT name cycles");
    CHECK(FCAudioZoneHitAt(NO, 105, YES, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitStepDown, "OUT minus");
    CHECK(FCAudioZoneHitAt(NO, 150, YES, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitStepUp, "OUT plus");
    // IN keeps its old map: prefix is part of the name, the number's halves step.
    CHECK(FCAudioZoneHitAt(YES, 10, YES, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitCycleDevice, "IN prefix cycles");
    CHECK(FCAudioZoneHitAt(YES, 120, YES, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitStepUp, "IN level top raises");
    CHECK(FCAudioZoneHitAt(YES, 120, NO, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitStepDown, "IN level bottom lowers");
    CHECK(FCAudioZoneHitAt(YES, 105, NO, pre, mn, lv, lvEnd, pl) == FCAudioZoneHitStepDown, "IN minus");
}

void test_output_hal_guards(void) {
    CHECK(FCReadOutputMuteState(kAudioObjectUnknown) == -1, "mute state of no device");
    CHECK(FCReadOutputLevel(kAudioObjectUnknown) < 0.0f, "level of no device");
    CHECK(FCWriteOutputMute(kAudioObjectUnknown, YES) == NO, "mute write to no device");
    CHECK(FCWriteOutputLevel(kAudioObjectUnknown, 0.1f) == NO, "level write to no device");
    CHECK(FCApplyOutputAction(kAudioObjectUnknown, FCOutputActionToggleMute, FCOutputKeyStep) == FCOutputOutcomeNoDevice,
          "action on no device");
    // The test hook must never fall through to the default output when its target is missing.
    CHECK(FCOutputTargetDevice(@"floating-clock test: no device has this name") == kAudioObjectUnknown,
          "missing override resolves to no device, not the default output");
}
