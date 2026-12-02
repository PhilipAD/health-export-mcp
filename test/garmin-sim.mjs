// A year of synthetic Garmin Connect data in the Personal API's real record shapes (field names and
// nesting from Garmin's OpenAPI document and from garth's recorded responses in fixtures/garmin).
// Deterministic (seeded), with what real accounts throw at an importer:
//   - seasons and training blocks, rest weeks;
//   - Europe/Berlin clock changes: a 23-hour and a 25-hour day (wellnessChronology says so);
//   - a trip to New York (jetLag.tripName, local times in UTC-5) and back;
//   - unworn days (no summary at all), stress -1 "not enough data", nights with no sleep record;
//   - days with two weigh-ins (scale in the morning, manual in the evening), weights in GRAMS;
//   - naps, sleep need, sleep scores with qualifiers;
//   - activities: runs, rides, strength (exercise sets), pool swims, a triathlon parent with three
//     child legs, a manual entry, and runs that Garmin Connect also wrote into Apple Health.
const DAY = 86400000;
export const addDays = (d, n) => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32); }

// Europe/Berlin offset (hours) at 00:00 local on a date, by the EU rule: clocks go forward at 02:00 on
// the last Sunday of March and back at 03:00 on the last Sunday of October, so that Sunday still starts
// on the old offset (29 Mar 2026 is the 23-hour day, 25 Oct 2026 the 25-hour one).
function lastSunday(year, month) { const d = new Date(Date.UTC(year, month + 1, 0)); d.setUTCDate(d.getUTCDate() - d.getUTCDay()); return d.toISOString().slice(0, 10); }
export function berlinOffset(day) {
  const y = Number(day.slice(0, 4));
  return day > lastSunday(y, 2) && day <= lastSunday(y, 9) ? 2 : 1;
}

export function simulateYear({ end = '2026-11-30', days = 365, seed = 7 } = {}) {
  const r = rng(seed);
  const start = addDays(end, -(days - 1));
  const trip = { from: addDays(start, 150), to: addDays(start, 158), name: 'New York', offset: -5 };
  const summaries = [], hrv = [], sleep = [], weight = [], activities = [];
  const truth = { unworn: [], noSleep: [], stressMissing: [], twoWeighIns: [], dst: [], tripDays: [], napDays: [] };
  let id = 21000000000;
  for (let i = 0; i < days; i++) {
    const d = addDays(start, i);
    const offset = d >= trip.from && d <= trip.to ? trip.offset : berlinOffset(d);
    const inTrip = d >= trip.from && d <= trip.to;
    // A Berlin day is 23 hours when clocks go forward overnight, 25 when they go back.
    const dayMinutes = inTrip ? 1440 : 1440 - (berlinOffset(addDays(d, 1)) - berlinOffset(d)) * 60;
    if (dayMinutes !== 1440) truth.dst.push({ d, minutes: dayMinutes });
    if (offset === trip.offset) truth.tripDays.push(d);
    const season = Math.sin((i / days) * 2 * Math.PI);
    const block = Math.floor(i / 28) % 4;             // three build weeks... one easy
    const unworn = i % 47 === 13;
    if (unworn) { truth.unworn.push(d); continue; }
    const steps = Math.round(7000 + 3000 * season + 2500 * r());
    const stress = i % 29 === 5 ? -1 : Math.round(28 + 10 * r() + (block === 3 ? -6 : 0));
    if (stress === -1) truth.stressMissing.push(d);
    const pad = (n) => String(n).padStart(2, '0');
    const gmtStart = new Date(Date.parse(`${d}T00:00:00Z`) - offset * 3600000).toISOString().slice(0, 19) + '.0';
    summaries.push({
      uuid: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`, userProfilePk: 99887766, calendarDate: d, source: 'DEVICE',
      includesWellnessData: true, includesActivityData: true,
      wellnessChronology: { startTimestampGmt: gmtStart, startTimestampLocal: `${d}T00:00:00.0`, endTimestampGmt: new Date(Date.parse(gmtStart + 'Z') + dayMinutes * 60000).toISOString().slice(0, 19) + '.0',
        endTimestampLocal: `${addDays(d, 1)}T00:00:00.0`, totalDurationInMillis: dayMinutes * 60000 },
      movement: { steps: { goal: 10000, value: steps, distanceInMeters: Math.round(steps * 0.78) }, pushes: { goal: 0, value: 0 },
        floorsAscended: { goal: 10, value: Math.round(8 + 6 * r()) }, floorsDescended: { goal: 10, value: Math.round(7 + 6 * r()) } },
      calories: { burnedResting: 1650, burnedActive: Math.round(steps * 0.05 + 150 * r()), burnedTotal: 0, consumedGoal: 2200, consumedValue: i % 3 === 0 ? 2100 : 0, consumedRemaining: 100 },
      heartRate: { minValue: 44, maxValue: 150 + Math.round(20 * r()), restingValue: Math.round(52 - 3 * season + 2 * r() + (offset === trip.offset ? 3 : 0)), alertCount: i === 200 ? 1 : 0 },
      intensityMinutes: { goal: 150, moderate: Math.round(20 * r()), vigorous: Math.round(25 * r()) },
      stress: { avgLevel: stress, maxLevel: stress < 0 ? -1 : 85, qualifier: stress < 0 ? 'unknown' : 'balanced', totalDurationInMillis: 60000000,
        restProportion: 0.4, activityProportion: 0.2, uncategorizedProportion: 0.05, lowStressProportion: 0.2, mediumStressProportion: 0.1, highStressProportion: 0.05,
        restDurationInMillis: 24000000, activityDurationInMillis: 12000000, uncategorizedDurationInMillis: 3000000, lowStressDurationInMillis: 12000000,
        mediumStressDurationInMillis: 6000000, highStressDurationInMillis: 3000000 },
      bodyBattery: { minValue: 15 + Math.round(10 * r()), maxValue: 70 + Math.round(25 * r()), chargedValue: 60, drainedValue: 58, latestValue: 40, endOfDayValue: 22,
        featureVersion: '3.0', dynamicFeedbackEvent: { eventTimestampGmt: `${d}T12:00:00.0`, bodyBatteryLevel: 'MODERATE', feedbackShortType: 'DAY_RECOVERING', feedbackLongType: 'DAY_RECOVERING_AND_INACTIVE' },
        endOfDayDynamicFeedbackEvent: { eventTimestampGmt: `${d}T22:00:00.0`, bodyBatteryLevel: 'LOW', feedbackShortType: 'SLEEP_PREPARATION', feedbackLongType: 'SLEEP_PREPARATION_RECOVERING' },
        activityEvents: [{ eventType: 'SLEEP', eventStartTimeGmt: `${d}T00:00:00.0`, durationInMilliseconds: 25200000, bodyBatteryImpact: 55, feedbackType: 'GOOD_SLEEP' }] },
      hydration: { goalInMl: 2500, goalInFractionalMl: 2500, consumedInFractionalMl: i % 2 ? 1800 : 0 },
      respiration: { avgValue: 14, maxValue: 21, minValue: 9, latestValue: 13, latestTimestampGmt: `${d}T20:00:00.0`, algorithmVersion: 100 },
      pulseOx: { avgValue: 96, minValue: 88, latestValue: 97, latestTimestampGmt: `${d}T05:00:00.0`, latestTimestampLocal: `${d}T06:00:00.0`, avgAltitudeInMeters: 120 },
      ...(offset === trip.offset && { jetLag: { tripName: trip.name } }),
    });
    hrv.push({ calendarDate: d, weeklyAvg: 58, lastNightAvg: Math.round(60 + 8 * season + 6 * r() - (offset === trip.offset ? 10 : 0)), lastNight5MinHigh: 95,
      baseline: { lowUpper: 48, balancedLow: 52, balancedUpper: 70, markerValue: 0.5 }, status: offset === trip.offset ? 'UNBALANCED' : 'BALANCED',
      feedbackPhrase: offset === trip.offset ? 'HRV_UNBALANCED_3' : 'HRV_BALANCED_2', createTimeStamp: `${d}T06:10:00.0` });
    if (i % 61 === 30) truth.noSleep.push(d);
    else {
      const asleep = Math.round(6.5 * 3600 + 3600 * r() + 1200 * season);
      const startMs = Date.parse(`${addDays(d, -1)}T22:45:00Z`) - offset * 3600000;
      const nap = i % 11 === 0;
      if (nap) truth.napDays.push(d);
      sleep.push({
        id: startMs, userProfilePK: 99887766, calendarDate: d, sleepTimeSeconds: asleep, napTimeSeconds: nap ? 1500 : 0,
        sleepWindowConfirmed: true, sleepWindowConfirmationType: 'enhanced_confirmed_final',
        sleepStartTimestampGMT: startMs, sleepEndTimestampGMT: startMs + asleep * 1000 + 900000,
        sleepStartTimestampLocal: startMs + offset * 3600000, sleepEndTimestampLocal: startMs + offset * 3600000 + asleep * 1000 + 900000,
        unmeasurableSleepSeconds: 0, deepSleepSeconds: Math.round(asleep * 0.2), lightSleepSeconds: Math.round(asleep * 0.52), remSleepSeconds: Math.round(asleep * 0.25),
        awakeSleepSeconds: 900, deviceRemCapable: true, retro: false, sleepFromDevice: true,
        averageSpO2Value: 94, lowestSpO2Value: 88, highestSpO2Value: 99, numberOfEventsBelowThreshold: i % 40 === 0 ? 3 : 0, spo2Threshold: 85,
        averageRespirationValue: 13.5, lowestRespirationValue: 9, highestRespirationValue: 18, awakeCount: Math.round(2 * r()), avgSleepStress: 14, avgHeartRate: 50,
        ageGroup: 'ADULT', sleepScoreFeedback: 'POSITIVE_RESTFUL', sleepScoreInsight: 'NONE', sleepScorePersonalizedInsight: 'NONE',
        sleepScores: { overall: { value: 70 + Math.round(20 * r()), qualifierKey: 'GOOD' }, deepPercentage: { value: 20, qualifierKey: 'GOOD', optimalStart: 16, optimalEnd: 33 },
          remPercentage: { value: 25, qualifierKey: 'EXCELLENT', optimalStart: 21, optimalEnd: 31 }, stress: { qualifierKey: 'GOOD', optimalStart: 0, optimalEnd: 15 } },
        sleepNeed: { userProfilePk: 99887766, deviceId: 3469703076, calendarDate: d, timestampGmt: `${addDays(d, -1)}T21:00:00`, baseline: 470, actual: block === 2 ? 500 : 470,
          feedback: block === 2 ? 'INCREASED' : 'NO_CHANGE', trainingFeedback: block === 2 ? 'HIGH_LOAD' : 'NO_CHANGE', sleepHistoryAdjustment: 'NO_CHANGE', hrvAdjustment: 'NO_CHANGE', napAdjustment: 'NO_CHANGE',
          displayedForTheDay: true, preferredActivityTracker: true },
        breathingDisruptionSeverity: 'NONE', userNote: 'private note that must never be stored',
        ...(nap && { dailyNapDTOS: [{ userProfilePK: 99887766, deviceId: 3469703076, calendarDate: d, napTimeSec: 1500,
          napStartTimestampGMT: `${d}T13:00:00.0`, napEndTimestampGMT: `${d}T13:25:00.0`, napFeedback: 'IDEAL_TIMING_IDEAL_DURATION', napSource: 1,
          napStartTimeOffset: offset * 60, napEndTimeOffset: offset * 60, createTimestampGMT: `${d}T13:30:00.0`, updateTimestampGMT: `${d}T13:30:00.0` }] }),
      });
    }
    if (i % 3 === 0) {
      const kg = 74.2 - (i / days) * 2 + (r() - 0.5) * 0.6;
      const w1 = { samplePk: 1700000000000 + i, date: Date.parse(`${d}T07:05:00Z`), calendarDate: d, weight: Math.round(kg * 1000), bmi: 23.1, bodyFat: 17.8, bodyWater: 58.2,
        boneMass: 3300, muscleMass: 33400, physiqueRating: 5, visceralFat: 6, metabolicAge: 34, sourceType: 'INDEX_SCALE', timestampGMT: Date.parse(`${d}T07:05:00Z`) - offset * 3600000, weightDelta: 100 };
      const all = [w1];
      if (i % 30 === 0) {
        truth.twoWeighIns.push(d);
        all.push({ ...w1, samplePk: w1.samplePk + 7, date: Date.parse(`${d}T21:00:00Z`), weight: w1.weight + 900, bmi: null, bodyFat: null, bodyWater: null, boneMass: null, muscleMass: null,
          physiqueRating: null, visceralFat: null, metabolicAge: null, sourceType: 'MANUAL', timestampGMT: Date.parse(`${d}T21:00:00Z`) - offset * 3600000, weightDelta: 900 });
      }
      weight.push({ summaryDate: d, numOfWeightEntries: all.length, minWeight: Math.min(...all.map((x) => x.weight)), maxWeight: Math.max(...all.map((x) => x.weight)), latestWeight: all.at(-1), allWeightMetrics: all });
    }
    const local = (h, m = 0) => `${d} ${pad(h)}:${pad(m)}:00`;
    const gmtOf = (h, m = 0) => new Date(Date.parse(`${d}T${pad(h)}:${pad(m)}:00Z`) - offset * 3600000).toISOString().replace('T', ' ').slice(0, 19);
    const act = (typeKey, h, durS, extra = {}) => {
      const a = { activityId: ++id, activityName: `${typeKey} ${d}`, startTimeLocal: local(h), startTimeGMT: gmtOf(h), activityType: { typeId: 1, typeKey, parentTypeId: 17, isHidden: false, restricted: false, trimmable: true },
        eventType: { typeId: 9, typeKey: 'uncategorized', sortOrder: 10 }, distance: 0, duration: durS, elapsedDuration: durS + 120, movingDuration: durS - 60,
        calories: Math.round(durS / 6), averageHR: 140, maxHR: 168, ownerId: 99887766, ownerDisplayName: 'someone', ownerFullName: 'Some One',
        startLatitude: 52.5, startLongitude: 13.4, endLatitude: 52.51, endLongitude: 13.41, locationName: 'Berlin', privacy: { typeId: 2, typeKey: 'private' },
        hrTimeInZone_1: durS * 0.1, hrTimeInZone_2: durS * 0.4, hrTimeInZone_3: durS * 0.3, hrTimeInZone_4: durS * 0.15, hrTimeInZone_5: durS * 0.05,
        aerobicTrainingEffect: 3.1, anaerobicTrainingEffect: 1.2, trainingEffectLabel: 'AEROBIC_BASE', activityTrainingLoad: 95, moderateIntensityMinutes: 10, vigorousIntensityMinutes: 30,
        differenceBodyBattery: -12, manufacturer: 'GARMIN', ...extra };
      activities.push(a); return a;
    };
    const weekday = new Date(`${d}T12:00:00Z`).getUTCDay();
    if (weekday === 2 || weekday === 4) act('running', 7, 2700 + Math.round(900 * r()), { distance: 9000, averageSpeed: 3.3, averageRunningCadenceInStepsPerMinute: 168,
      avgVerticalOscillation: 8.9, avgGroundContactTime: 245, avgStrideLength: 118, vO2MaxValue: 52, splitSummaries: [{ noOfSplits: 9, splitType: 'INTERVAL_ACTIVE', distance: 9000, duration: 2700 }] });
    if (weekday === 6) act('road_biking', 9, 7200, { distance: 60000, avgPower: 205, normPower: 221, maxPower: 690, trainingStressScore: 98, intensityFactor: 0.82,
      powerTimeInZone_1: 600, powerTimeInZone_2: 3000, powerTimeInZone_3: 2400, maxAvgPower_1200: 240, averageBikingCadenceInRevPerMinute: 88 });
    if (weekday === 1) act('strength_training', 18, 2400, { totalSets: 12, activeSets: 12, totalReps: 96,
      summarizedExerciseSets: [{ category: 'SQUAT', subCategory: 'BARBELL_BACK_SQUAT', reps: 24, volume: 2400, duration: 600, sets: 3, maxWeight: 100000 }] });
    if (weekday === 3) act('lap_swimming', 19, 1800, { distance: 2000, poolLength: 2500, unitOfPoolLength: { unitKey: 'meter', factor: 100 }, activeLengths: 80, averageSwolf: 38, strokes: 1400, avgStrokes: 17.5 });
    if (i === 250) {
      const parent = act('multi_sport', 8, 9000, { isParent: true, parent: true, distance: 51500 });
      act('open_water_swimming', 8, 1800, { parentId: parent.activityId, distance: 1500 });
      act('road_biking', 8, 4800, { parentId: parent.activityId, distance: 40000 });
      act('running', 10, 2400, { parentId: parent.activityId, distance: 10000 });
    }
    if (i === 100) act('yoga', 20, 3600, { manualActivity: true, distance: null });
  }
  return { start, end, summaries, hrv, sleep, weight, activities, truth, trip };
}

/** The same runs as Apple Health would hold them after Garmin Connect synced into it (source "Garmin"),
 *  a few seconds off and slightly shorter, as a real double recording looks. */
export function healthCopiesOf(sim, everyNth = 2) {
  return sim.activities.filter((a) => a.activityType.typeKey === 'running' && !a.parentId).filter((_, i) => i % everyNth === 0).map((a) => {
    const startLocal = a.startTimeLocal.replace(' ', 'T');
    const off = (Date.parse(startLocal + 'Z') - Date.parse(a.startTimeGMT.replace(' ', 'T') + 'Z')) / 3600000;
    const sign = off < 0 ? '-' : '+', hh = String(Math.abs(off)).padStart(2, '0');
    const s = new Date(Date.parse(startLocal + 'Z') + 20000).toISOString().slice(0, 19);
    const e = new Date(Date.parse(startLocal + 'Z') + 20000 + (a.duration - 40) * 1000).toISOString().slice(0, 19);
    return { id: `hk-${a.activityId}`, name: 'Running', activityType: 37, start: `${s}${sign}${hh}:00`, end: `${e}${sign}${hh}:00`, duration: a.duration - 40, source: 'Garmin' };
  });
}
