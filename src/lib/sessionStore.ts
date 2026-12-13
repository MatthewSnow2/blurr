import { sha256, sha256Portable } from './sha256.ts';

export const MAX_SESSION_BYTES = 15 * 1024 * 1024;
export const MAX_SESSION_SAMPLES = 50_000;

const STORAGE_PREFIX = 'blurr.local-session.v1.';

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export interface ReplaySample {
  sequence: number;
  timeS: number;
  positionUnit: 'm' | 'source_unit_unavailable';
  poseXM: number | null;
  poseYM: number | null;
  headingRad: number | null;
  speedMps: number | null;
  steeringRad: number | null;
  throttle: number | null;
  lateralDeviationM: number | null;
  headingDeviationRad: number | null;
  referenceSM: number | null;
  optimalSpeedMps: number | null;
  curvaturePerM: number | null;
  // Present only on sources that report them (ACC and AC). They are optional, not
  // null-filled, so the canonical digest of F1TENTH and AutoDRIVE sessions
  // imported before these fields existed does not change.
  brake?: number | null;
  trackPosition?: number | null;
  lap?: number | null;
}

export interface PauseGap {
  startS: number;
  durationS: number;
}

export interface SessionCapabilities {
  pose: 'measured_m' | 'reported_source_unit' | 'unavailable';
  speed: 'measured_mps' | 'unavailable';
  steering: 'measured_rad' | 'reported_source_unit' | 'unavailable';
  throttle: 'reported_source_unit' | 'unavailable';
  reference: 'raceline' | 'unavailable';
  braking: 'reported_source_unit' | 'unavailable';
  collision: 'unavailable';
}

export type SessionSource = 'f1tenth' | 'autodrive' | 'acc' | 'ac';
export type SessionSimulator = 'f1tenth_gym' | 'AutoDRIVE Simulator' | 'Assetto Corsa Competizione' | 'Assetto Corsa';

export interface StoredSession {
  schemaVersion: 'blurr.local-session.v1';
  id: string;
  source: SessionSource;
  simulator: SessionSimulator;
  circuitName: string;
  capturedAtUtc: string;
  importedAtUtc: string;
  sourceFileName: string;
  sourceFileBytes: number;
  sourceFileSha256: string;
  canonicalSha256: string;
  analysisVersion: 'raceline-v2' | 'raw-v1';
  referenceKind: 'raceline' | 'unavailable';
  seed: number | null;
  timestepS: number | null;
  durationS: number;
  sampleCount: number;
  meanAbsLateralDeviationM: number | null;
  maxAbsLateralDeviationM: number | null;
  droppedFrames: number;
  capabilities: SessionCapabilities;
  samples: ReplaySample[];
  // ACC and AC only: stretches where the game was paused. durationS includes them.
  pauseGaps?: PauseGap[];
}

export interface StorageLike {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const recordAt = (value: unknown, path: string): Record<string, unknown> => {
  if (!isRecord(value)) throw new Error(`${path} must be an object`);
  return value;
};

const arrayAt = (value: unknown, path: string): unknown[] => {
  if (!Array.isArray(value)) throw new Error(`${path} must be an array`);
  return value;
};

const stringAt = (value: unknown, path: string): string => {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${path} must be a non-empty string`);
  return value;
};

const numberAt = (value: unknown, path: string): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`${path} must be a finite number`);
  return value;
};

const integerAt = (value: unknown, path: string): number => {
  const parsed = numberAt(value, path);
  if (!Number.isInteger(parsed)) throw new Error(`${path} must be an integer`);
  return parsed;
};

const optionalNumberAt = (value: unknown, path: string): number | null =>
  value === null || value === undefined ? null : numberAt(value, path);

const optionalVectorAt = (value: unknown, path: string, minimumLength: number): number[] | null => {
  if (value === null || value === undefined) return null;
  const vector = arrayAt(value, path);
  if (vector.length < minimumLength || vector.length > 4) throw new Error(`${path} has an unsupported vector length`);
  return vector.map((entry, index) => numberAt(entry, `${path}[${index}]`));
};

const assertExact = (actual: unknown, expected: string, path: string): void => {
  if (actual !== expected) throw new Error(`${path} must equal ${expected}`);
};

const stableStringify = (value: JsonValue): string => {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`);
  return `{${entries.join(',')}}`;
};

const asJsonValue = (value: unknown): JsonValue => value as JsonValue;

const nearlyEqual = (left: number, right: number, tolerance = 1e-12): boolean =>
  Math.abs(left - right) <= tolerance * Math.max(1, Math.abs(left), Math.abs(right));

interface NormalizedCore {
  schemaVersion: 'blurr.local-session.v1';
  source: SessionSource;
  simulator: SessionSimulator;
  circuitName: string;
  capturedAtUtc: string;
  analysisVersion: 'raceline-v2' | 'raw-v1';
  referenceKind: 'raceline' | 'unavailable';
  seed: number | null;
  timestepS: number | null;
  durationS: number;
  sampleCount: number;
  meanAbsLateralDeviationM: number | null;
  maxAbsLateralDeviationM: number | null;
  droppedFrames: number;
  capabilities: SessionCapabilities;
  samples: ReplaySample[];
  // ACC and AC only: stretches where the game was paused. durationS includes them.
  pauseGaps?: PauseGap[];
}

const normalizeF1Capture = (input: unknown): NormalizedCore => {
  const root = recordAt(input, 'capture');
  const runtime = recordAt(root.runtime, 'runtime');
  const circuit = recordAt(root.circuit, 'circuit');
  const outcome = recordAt(root.outcome, 'outcome');
  const rawSamples = arrayAt(root.samples, 'samples');

  assertExact(root.schema_version, 'blurr.telemetry-session.v1', 'schema_version');
  assertExact(root.source_kind, 'f1tenth', 'source_kind');
  assertExact(root.status, 'sealed', 'status');
  assertExact(runtime.simulator, 'f1tenth_gym', 'runtime.simulator');
  assertExact(runtime.analysis_version, 'raceline-v2', 'runtime.analysis_version');
  assertExact(runtime.reference_kind, 'raceline', 'runtime.reference_kind');
  const timestepS = numberAt(runtime.timestep_s, 'runtime.timestep_s');
  if (timestepS <= 0) throw new Error('runtime.timestep_s must be positive');

  if (rawSamples.length === 0) throw new Error('samples must not be empty');
  if (rawSamples.length > MAX_SESSION_SAMPLES) {
    throw new Error(`samples exceeds the ${MAX_SESSION_SAMPLES} sample limit`);
  }

  let previousSequence = -1;
  let previousTime = -1;
  const samples = rawSamples.map((value, index): ReplaySample => {
    const sample = recordAt(value, `samples[${index}]`);
    const observation = recordAt(sample.observation, `samples[${index}].observation`);
    const analysis = recordAt(sample.analysis, `samples[${index}].analysis`);
    const sequence = integerAt(sample.step_index, `samples[${index}].step_index`);
    const timeS = numberAt(sample.sim_time_s, `samples[${index}].sim_time_s`);
    if (sequence <= previousSequence) throw new Error('sample sequence must be strictly increasing');
    if (timeS <= previousTime) throw new Error('sample time must be strictly increasing');
    if (!nearlyEqual(timeS, sequence * timestepS)) throw new Error('sample time does not match sequence and runtime timestep');
    previousSequence = sequence;
    previousTime = timeS;
    assertExact(analysis.analysis_version, 'raceline-v2', `samples[${index}].analysis.analysis_version`);
    assertExact(analysis.reference_kind, 'raceline', `samples[${index}].analysis.reference_kind`);

    return {
      sequence,
      timeS,
      positionUnit: 'm',
      poseXM: numberAt(observation.pose_x_m, `samples[${index}].observation.pose_x_m`),
      poseYM: numberAt(observation.pose_y_m, `samples[${index}].observation.pose_y_m`),
      headingRad: numberAt(observation.pose_theta_rad, `samples[${index}].observation.pose_theta_rad`),
      speedMps: numberAt(observation.linear_vel_x_mps, `samples[${index}].observation.linear_vel_x_mps`),
      steeringRad: numberAt(observation.steering_delta_rad, `samples[${index}].observation.steering_delta_rad`),
      throttle: null,
      lateralDeviationM: numberAt(analysis.lateral_dev_m, `samples[${index}].analysis.lateral_dev_m`),
      headingDeviationRad: numberAt(analysis.heading_dev_rad, `samples[${index}].analysis.heading_dev_rad`),
      referenceSM: numberAt(analysis.s_frenet, `samples[${index}].analysis.s_frenet`),
      optimalSpeedMps: numberAt(analysis.speed_optimal_mps, `samples[${index}].analysis.speed_optimal_mps`),
      curvaturePerM: numberAt(analysis.curvature_now, `samples[${index}].analysis.curvature_now`),
    };
  });

  const sampleCount = integerAt(outcome.sample_count, 'outcome.sample_count');
  if (sampleCount !== samples.length) throw new Error('outcome.sample_count does not match samples');
  const computedMean = samples.reduce((sum, sample) => sum + Math.abs(sample.lateralDeviationM!), 0) / samples.length;
  const computedMax = Math.max(...samples.map((sample) => Math.abs(sample.lateralDeviationM!)));
  const reportedMean = numberAt(outcome.mean_abs_raceline_deviation_m, 'outcome.mean_abs_raceline_deviation_m');
  const reportedMax = numberAt(outcome.max_abs_raceline_deviation_m, 'outcome.max_abs_raceline_deviation_m');
  if (!nearlyEqual(computedMean, reportedMean) || !nearlyEqual(computedMax, reportedMax)) {
    throw new Error('reported lateral-deviation summary does not match samples');
  }

  const capturedAtUtc = stringAt(root.captured_at_utc, 'captured_at_utc');
  if (!Number.isFinite(Date.parse(capturedAtUtc))) throw new Error('captured_at_utc must be an ISO timestamp');

  return {
    schemaVersion: 'blurr.local-session.v1',
    source: 'f1tenth',
    simulator: 'f1tenth_gym',
    circuitName: stringAt(circuit.name, 'circuit.name'),
    capturedAtUtc,
    analysisVersion: 'raceline-v2',
    referenceKind: 'raceline',
    seed: integerAt(runtime.seed, 'runtime.seed'),
    timestepS,
    durationS: samples[samples.length - 1].timeS - samples[0].timeS,
    sampleCount,
    meanAbsLateralDeviationM: reportedMean,
    maxAbsLateralDeviationM: reportedMax,
    droppedFrames: 0,
    capabilities: {
      pose: 'measured_m',
      speed: 'measured_mps',
      steering: 'measured_rad',
      throttle: 'unavailable',
      reference: 'raceline',
      braking: 'unavailable',
      collision: 'unavailable',
    },
    samples,
  };
};

const normalizeAutoDriveCapture = (input: unknown): NormalizedCore => {
  const root = recordAt(input, 'capture');
  const runtime = recordAt(root.runtime, 'runtime');
  const outcome = recordAt(root.outcome, 'outcome');
  const rawSamples = arrayAt(root.samples, 'samples');
  assertExact(root.schema_version, 'blurr.telemetry-session.v1', 'schema_version');
  assertExact(root.source_kind, 'autodrive', 'source_kind');
  assertExact(root.status, 'sealed', 'status');
  assertExact(runtime.simulator, 'AutoDRIVE Simulator', 'runtime.simulator');
  assertExact(runtime.receive_clock, 'python.time.monotonic', 'runtime.receive_clock');
  assertExact(runtime.bridge_mode, 'telemetry_only_no_command_reply', 'runtime.bridge_mode');

  if (rawSamples.length === 0) throw new Error('samples must not be empty');
  if (rawSamples.length > MAX_SESSION_SAMPLES) throw new Error(`samples exceeds the ${MAX_SESSION_SAMPLES} sample limit`);
  let previousSequence = -1;
  let previousTime = -1;
  const samples = rawSamples.map((value, index): ReplaySample => {
    const sample = recordAt(value, `samples[${index}]`);
    const telemetry = recordAt(sample.telemetry, `samples[${index}].telemetry`);
    const sequence = integerAt(sample.sequence, `samples[${index}].sequence`);
    const timeS = numberAt(sample.received_monotonic_s, `samples[${index}].received_monotonic_s`);
    if (sequence <= previousSequence) throw new Error('sample sequence must be strictly increasing');
    if (timeS < 0 || timeS <= previousTime) throw new Error('sample receive time must be nonnegative and strictly increasing');
    previousSequence = sequence;
    previousTime = timeS;
    const position = optionalVectorAt(telemetry.position, `samples[${index}].telemetry.position`, 2);
    // Validate bounded orientation vectors if present, but make no angle-unit claim.
    optionalVectorAt(telemetry.orientation_euler, `samples[${index}].telemetry.orientation_euler`, 3);
    optionalVectorAt(telemetry.orientation_quaternion, `samples[${index}].telemetry.orientation_quaternion`, 4);
    return {
      sequence,
      timeS,
      positionUnit: 'source_unit_unavailable',
      poseXM: position?.[0] ?? null,
      poseYM: position?.[1] ?? null,
      headingRad: null,
      speedMps: null,
      steeringRad: optionalNumberAt(telemetry.steering, `samples[${index}].telemetry.steering`),
      throttle: optionalNumberAt(telemetry.throttle, `samples[${index}].telemetry.throttle`),
      lateralDeviationM: null,
      headingDeviationRad: null,
      referenceSM: null,
      optimalSpeedMps: null,
      curvaturePerM: null,
    };
  });

  const sampleCount = integerAt(outcome.sample_count, 'outcome.sample_count');
  if (sampleCount !== samples.length) throw new Error('outcome.sample_count does not match samples');
  const droppedFrames = integerAt(outcome.dropped_frames, 'outcome.dropped_frames');
  if (droppedFrames < 0) throw new Error('outcome.dropped_frames must be nonnegative');
  const capturedAtUtc = stringAt(root.captured_at_utc, 'captured_at_utc');
  if (!Number.isFinite(Date.parse(capturedAtUtc))) throw new Error('captured_at_utc must be an ISO timestamp');
  const vehicleId = stringAt(runtime.vehicle_id, 'runtime.vehicle_id');

  return {
    schemaVersion: 'blurr.local-session.v1',
    source: 'autodrive',
    simulator: 'AutoDRIVE Simulator',
    circuitName: `AutoDRIVE ${vehicleId} telemetry`,
    capturedAtUtc,
    analysisVersion: 'raw-v1',
    referenceKind: 'unavailable',
    seed: null,
    timestepS: null,
    durationS: samples[samples.length - 1].timeS - samples[0].timeS,
    sampleCount,
    meanAbsLateralDeviationM: null,
    maxAbsLateralDeviationM: null,
    droppedFrames,
    capabilities: {
      pose: samples.some((sample) => sample.poseXM !== null && sample.poseYM !== null) ? 'reported_source_unit' : 'unavailable',
      speed: 'unavailable',
      steering: 'reported_source_unit',
      throttle: 'reported_source_unit',
      reference: 'unavailable',
      braking: 'unavailable',
      collision: 'unavailable',
    },
    samples,
  };
};

const unitIntervalAt = (value: unknown, path: string): number => {
  const parsed = numberAt(value, path);
  if (parsed < 0 || parsed > 1) throw new Error(`${path} must be between 0 and 1`);
  return parsed;
};

interface AssettoKind {
  source: 'acc' | 'ac';
  simulator: 'Assetto Corsa Competizione' | 'Assetto Corsa';
  // Original AC resets its completed-lap counter to 0 when the driver restarts
  // the session, and one recording can contain a restart. ACC does not.
  lapMayResetToZero: boolean;
}

const ACC_KIND: AssettoKind = { source: 'acc', simulator: 'Assetto Corsa Competizione', lapMayResetToZero: false };
const AC_KIND: AssettoKind = { source: 'ac', simulator: 'Assetto Corsa', lapMayResetToZero: true };

const normalizeAssettoCapture = (input: unknown, kind: AssettoKind): NormalizedCore => {
  const root = recordAt(input, 'capture');
  const runtime = recordAt(root.runtime, 'runtime');
  const circuit = recordAt(root.circuit, 'circuit');
  const outcome = recordAt(root.outcome, 'outcome');
  const rawSamples = arrayAt(root.samples, 'samples');
  assertExact(root.schema_version, 'blurr.telemetry-session.v1', 'schema_version');
  assertExact(root.source_kind, kind.source, 'source_kind');
  assertExact(root.status, 'sealed', 'status');
  assertExact(runtime.simulator, kind.simulator, 'runtime.simulator');
  assertExact(runtime.receive_clock, 'python.time.perf_counter', 'runtime.receive_clock');
  assertExact(runtime.ingest, 'shared_memory', 'runtime.ingest');

  if (rawSamples.length === 0) throw new Error('samples must not be empty');
  if (rawSamples.length > MAX_SESSION_SAMPLES) throw new Error(`samples exceeds the ${MAX_SESSION_SAMPLES} sample limit`);
  let previousSequence = -1;
  let previousTime = -1;
  let previousLap = 0;
  const samples = rawSamples.map((value, index): ReplaySample => {
    const sample = recordAt(value, `samples[${index}]`);
    const path = `samples[${index}].telemetry`;
    const telemetry = recordAt(sample.telemetry, path);
    const sequence = integerAt(sample.sequence, `samples[${index}].sequence`);
    const timeS = numberAt(sample.received_monotonic_s, `samples[${index}].received_monotonic_s`);
    if (sequence <= previousSequence) throw new Error('sample sequence must be strictly increasing');
    if (timeS < 0 || timeS <= previousTime) throw new Error('sample receive time must be nonnegative and strictly increasing');
    previousSequence = sequence;
    previousTime = timeS;
    const speedMps = numberAt(telemetry.speed_mps, `${path}.speed_mps`);
    if (speedMps < 0) throw new Error(`${path}.speed_mps must be nonnegative`);
    const lap = integerAt(telemetry.lap, `${path}.lap`);
    if (lap < previousLap && !(kind.lapMayResetToZero && lap === 0)) {
      throw new Error(kind.lapMayResetToZero
        ? `${path}.lap must not decrease, except a reset to 0 on a session restart`
        : `${path}.lap must not decrease`);
    }
    previousLap = lap;
    // World position and heading are checked for shape only. Which axes are
    // horizontal has not been verified against a moving recording, so no pose
    // is claimed until it has.
    optionalVectorAt(telemetry.position, `${path}.position`, 3);
    optionalNumberAt(telemetry.heading_rad, `${path}.heading_rad`);
    return {
      sequence,
      timeS,
      positionUnit: 'source_unit_unavailable',
      poseXM: null,
      poseYM: null,
      headingRad: null,
      speedMps,
      steeringRad: numberAt(telemetry.steering, `${path}.steering`),
      throttle: unitIntervalAt(telemetry.throttle, `${path}.throttle`),
      lateralDeviationM: null,
      headingDeviationRad: null,
      referenceSM: null,
      optimalSpeedMps: null,
      curvaturePerM: null,
      brake: unitIntervalAt(telemetry.brake, `${path}.brake`),
      trackPosition: unitIntervalAt(telemetry.spline, `${path}.spline`),
      lap,
    };
  });

  const sampleCount = integerAt(outcome.sample_count, 'outcome.sample_count');
  if (sampleCount !== samples.length) throw new Error('outcome.sample_count does not match samples');
  const droppedFrames = integerAt(outcome.dropped_frames, 'outcome.dropped_frames');
  if (droppedFrames < 0) throw new Error('outcome.dropped_frames must be nonnegative');
  const durationS = samples[samples.length - 1].timeS - samples[0].timeS;
  const pauseGaps = arrayAt(outcome.pause_gaps, 'outcome.pause_gaps').map((value, index): PauseGap => {
    const gap = recordAt(value, `outcome.pause_gaps[${index}]`);
    const startS = numberAt(gap.start_s, `outcome.pause_gaps[${index}].start_s`);
    const gapDurationS = numberAt(gap.duration_s, `outcome.pause_gaps[${index}].duration_s`);
    if (startS < 0 || gapDurationS <= 0) throw new Error(`outcome.pause_gaps[${index}] must have a nonnegative start and a positive duration`);
    return { startS, durationS: gapDurationS };
  });
  const pausedS = pauseGaps.reduce((sum, gap) => sum + gap.durationS, 0);
  if (pausedS > durationS && !nearlyEqual(pausedS, durationS)) throw new Error('outcome.pause_gaps exceed the session duration');
  const capturedAtUtc = stringAt(root.captured_at_utc, 'captured_at_utc');
  if (!Number.isFinite(Date.parse(capturedAtUtc))) throw new Error('captured_at_utc must be an ISO timestamp');

  return {
    schemaVersion: 'blurr.local-session.v1',
    source: kind.source,
    simulator: kind.simulator,
    circuitName: stringAt(circuit.name, 'circuit.name'),
    capturedAtUtc,
    analysisVersion: 'raw-v1',
    referenceKind: 'unavailable',
    seed: null,
    timestepS: null,
    durationS,
    sampleCount,
    meanAbsLateralDeviationM: null,
    maxAbsLateralDeviationM: null,
    droppedFrames,
    capabilities: {
      pose: 'unavailable',
      speed: 'measured_mps',
      steering: 'reported_source_unit',
      throttle: 'reported_source_unit',
      reference: 'unavailable',
      braking: 'reported_source_unit',
      collision: 'unavailable',
    },
    samples,
    pauseGaps,
  };
};

export const importSealedSessionFile = async (
  file: Pick<File, 'name' | 'size' | 'arrayBuffer'>,
  importedAtUtc = new Date().toISOString(),
): Promise<StoredSession> => {
  if (!file.name.toLowerCase().endsWith('.json')) throw new Error('Only sealed JSON capture files are supported');
  if (file.size <= 0) throw new Error('Session file is empty');
  if (file.size > MAX_SESSION_BYTES) throw new Error(`Session exceeds the ${MAX_SESSION_BYTES} byte limit`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.byteLength !== file.size) throw new Error('Session byte count changed while reading');
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new Error('Session is not valid UTF-8 JSON');
  }
  const root = recordAt(parsed, 'capture');
  const core = root.source_kind === 'f1tenth'
    ? normalizeF1Capture(parsed)
    : root.source_kind === 'autodrive'
      ? normalizeAutoDriveCapture(parsed)
      : root.source_kind === 'acc'
        ? normalizeAssettoCapture(parsed, ACC_KIND)
        : root.source_kind === 'ac'
          ? normalizeAssettoCapture(parsed, AC_KIND)
          : (() => { throw new Error('source_kind must be f1tenth, autodrive, acc or ac'); })();
  const canonicalBytes = new TextEncoder().encode(stableStringify(asJsonValue(core)));
  const [sourceFileSha256, canonicalSha256] = await Promise.all([sha256(bytes), sha256(canonicalBytes)]);
  return {
    ...core,
    id: `${core.source}:${canonicalSha256.slice(0, 24)}`,
    importedAtUtc,
    sourceFileName: file.name,
    sourceFileBytes: bytes.byteLength,
    sourceFileSha256,
    canonicalSha256,
  };
};

const isStoredSession = (value: unknown): value is StoredSession => {
  if (!isRecord(value) || value.schemaVersion !== 'blurr.local-session.v1'
    || (value.source !== 'f1tenth' && value.source !== 'autodrive' && value.source !== 'acc' && value.source !== 'ac')
    || typeof value.canonicalSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.canonicalSha256)
    || value.id !== `${value.source}:${value.canonicalSha256.slice(0, 24)}`
    || !Array.isArray(value.samples) || value.samples.length < 1 || value.samples.length > MAX_SESSION_SAMPLES
    || value.sampleCount !== value.samples.length
    || typeof value.sourceFileName !== 'string' || typeof value.sourceFileBytes !== 'number'
    || !Number.isSafeInteger(value.sourceFileBytes) || value.sourceFileBytes < 1 || value.sourceFileBytes > MAX_SESSION_BYTES
    || typeof value.sourceFileSha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sourceFileSha256)
    || typeof value.importedAtUtc !== 'string' || !Number.isFinite(Date.parse(value.importedAtUtc))) return false;
  // Reconstruct exactly the same canonical core used by the sealed importer.
  // Metadata outside this core is context, not checksum-authenticated evidence.
  const session = value as unknown as StoredSession;
  const core: NormalizedCore = {
    schemaVersion: session.schemaVersion, source: session.source, simulator: session.simulator,
    circuitName: session.circuitName, capturedAtUtc: session.capturedAtUtc,
    analysisVersion: session.analysisVersion, referenceKind: session.referenceKind,
    seed: session.seed, timestepS: session.timestepS, durationS: session.durationS,
    sampleCount: session.sampleCount, meanAbsLateralDeviationM: session.meanAbsLateralDeviationM,
    maxAbsLateralDeviationM: session.maxAbsLateralDeviationM, droppedFrames: session.droppedFrames,
    capabilities: session.capabilities, samples: session.samples,
    // Left out when absent so sessions stored before pauseGaps existed keep their digest.
    ...(session.pauseGaps === undefined ? {} : { pauseGaps: session.pauseGaps }),
  };
  try { return sha256Portable(new TextEncoder().encode(stableStringify(asJsonValue(core)))) === session.canonicalSha256; }
  catch { return false; }
};

export function assertStoredSessionIntegrity(value: unknown): asserts value is StoredSession {
  if (!isStoredSession(value)) throw new Error('SESSION_INTEGRITY_INVALID');
}

export class LocalSessionStore {
  private readonly storage: StorageLike;

  constructor(storage: StorageLike) {
    this.storage = storage;
  }

  save(session: StoredSession): StoredSession {
    assertStoredSessionIntegrity(session);
    const key = `${STORAGE_PREFIX}${session.id}`;
    const existing = this.storage.getItem(key);
    if (existing !== null) {
      let parsed: unknown = null;
      try { parsed = JSON.parse(existing); } catch { /* A validated reimport can repair corrupt cache bytes. */ }
      if (isStoredSession(parsed)) {
        if (parsed.canonicalSha256 !== session.canonicalSha256) throw new Error(`Stored session collision for ${session.id}`);
        return parsed;
      }
      // Only this exact, freshly validated session key is repaired. Other history is preserved.
    }
    this.storage.setItem(key, JSON.stringify(session));
    return session;
  }

  list(): StoredSession[] {
    const sessions: StoredSession[] = [];
    for (let index = 0; index < this.storage.length; index += 1) {
      const key = this.storage.key(index);
      if (!key?.startsWith(STORAGE_PREFIX)) continue;
      const raw = this.storage.getItem(key);
      if (raw === null) continue;
      try {
        const parsed: unknown = JSON.parse(raw);
        if (isStoredSession(parsed)) sessions.push(parsed);
      } catch {
        // Corrupt entries are isolated and omitted; a valid session is never replaced by them.
      }
    }
    return sessions.sort((left, right) => right.capturedAtUtc.localeCompare(left.capturedAtUtc));
  }

  load(id: string): StoredSession | null {
    const raw = this.storage.getItem(`${STORAGE_PREFIX}${id}`);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!isStoredSession(parsed)) throw new Error(`Stored session ${id} is corrupt`);
    return parsed;
  }

  remove(id: string): void {
    this.storage.removeItem(`${STORAGE_PREFIX}${id}`);
  }
}
