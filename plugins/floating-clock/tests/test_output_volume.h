// OUT zone mute and level control (2026-11-29, OutputVolumeControl). The plan, the grid
// snapping and the click hit map are pure and checked here, including a sweep that locks the
// safety rules (no automatic raise, only a click unmutes). The HAL side is checked only for its
// guards: nothing in `make test` writes to an audio device. The write path is exercised live by
// scripts/audio-diagnostics/fc-output-control-probe.m against a device nobody listens to.
#import <Foundation/Foundation.h>

NS_ASSUME_NONNULL_BEGIN

extern int failures;  // defined in test_session.m

void test_output_level_snaps_to_key_grid(void);
void test_output_plan_toggle_mute(void);
void test_output_plan_plus_on_muted_only_unmutes(void);
void test_output_plan_steps_and_ends(void);
void test_output_plan_safety_sweep(void);
void test_audio_zone_hit_map(void);
void test_output_hal_guards(void);

NS_ASSUME_NONNULL_END
