/**
 * RetraceIt FIT Codec — Clean-room MIT implementation of the FIT binary protocol.
 *
 * SPDX-License-Identifier: MIT
 * Copyright (c) 2026 RetraceIt contributors
 *
 * Implements the standard FIT binary wire format (header, CRC-16, definition/data
 * messages, compressed timestamps, endianness, scale/offset, FIT epoch dates, and
 * common activity messages) with zero third-party or proprietary SDK code.
 */

const FIT_EPOCH_MS = Date.UTC(1989, 11, 31, 0, 0, 0);

const CRC_TABLE = new Uint16Array([
  0x0000, 0xcc01, 0xd801, 0x1400, 0xf001, 0x3c00, 0x2800, 0xe401,
  0xa001, 0x6c00, 0x7800, 0xb401, 0x5000, 0x9c01, 0x8801, 0x4400,
]);

function crc16(bytes, start = 0, end = bytes.length, init = 0) {
  let crc = init & 0xffff;
  for (let i = start; i < end; i++) {
    const b = bytes[i];
    let tmp = CRC_TABLE[crc & 0x0f];
    crc = ((crc >> 4) & 0x0fff) ^ tmp ^ CRC_TABLE[b & 0x0f];
    tmp = CRC_TABLE[crc & 0x0f];
    crc = ((crc >> 4) & 0x0fff) ^ tmp ^ CRC_TABLE[(b >> 4) & 0x0f];
  }
  return crc & 0xffff;
}

const BaseType = {
  ENUM: 0x00,
  SINT8: 0x01,
  UINT8: 0x02,
  SINT16: 0x83,
  UINT16: 0x84,
  SINT32: 0x85,
  UINT32: 0x86,
  STRING: 0x07,
  FLOAT32: 0x88,
  FLOAT64: 0x89,
  UINT8Z: 0x0a,
  UINT16Z: 0x8b,
  UINT32Z: 0x8c,
  BYTE: 0x0d,
  SINT64: 0x8e,
  UINT64: 0x8f,
  UINT64Z: 0x90,
};

const BASE_TYPE_INFO = {
  [BaseType.ENUM]: { size: 1, invalid: 0xff, kind: "uint" },
  [BaseType.SINT8]: { size: 1, invalid: 0x7f, kind: "int" },
  [BaseType.UINT8]: { size: 1, invalid: 0xff, kind: "uint" },
  [BaseType.SINT16]: { size: 2, invalid: 0x7fff, kind: "int" },
  [BaseType.UINT16]: { size: 2, invalid: 0xffff, kind: "uint" },
  [BaseType.SINT32]: { size: 4, invalid: 0x7fffffff, kind: "int" },
  [BaseType.UINT32]: { size: 4, invalid: 0xffffffff, kind: "uint" },
  [BaseType.STRING]: { size: 1, invalid: 0x00, kind: "string" },
  [BaseType.FLOAT32]: { size: 4, invalid: null, kind: "float32" },
  [BaseType.FLOAT64]: { size: 8, invalid: null, kind: "float64" },
  [BaseType.UINT8Z]: { size: 1, invalid: 0x00, kind: "uint" },
  [BaseType.UINT16Z]: { size: 2, invalid: 0x0000, kind: "uint" },
  [BaseType.UINT32Z]: { size: 4, invalid: 0x00000000, kind: "uint" },
  [BaseType.BYTE]: { size: 1, invalid: 0xff, kind: "uint" },
  [BaseType.SINT64]: { size: 8, invalid: 0x7fffffffffffffffn, kind: "int64" },
  [BaseType.UINT64]: { size: 8, invalid: 0xffffffffffffffffn, kind: "uint64" },
  [BaseType.UINT64Z]: { size: 8, invalid: 0n, kind: "uint64" },
};

const MESG_NUM = {
  FILE_ID: 0,
  CAPABILITIES: 1,
  DEVICE_SETTINGS: 2,
  USER_PROFILE: 3,
  HRM_PROFILE: 4,
  SDM_PROFILE: 5,
  BIKE_PROFILE: 6,
  ZONES_TARGET: 7,
  HR_ZONE: 8,
  POWER_ZONE: 9,
  MET_ZONE: 10,
  SPORT: 12,
  GOAL: 15,
  SESSION: 18,
  LAP: 19,
  RECORD: 20,
  EVENT: 21,
  DEVICE_INFO: 23,
  WORKOUT: 26,
  WORKOUT_STEP: 27,
  ACTIVITY: 34,
  FILE_CREATOR: 49,
  TRAINING_FILE: 72,
  HRV: 78,
  GPS_METADATA: 160,
  FIELD_DESCRIPTION: 206,
  DEVELOPER_DATA_ID: 207,
  TIME_IN_ZONE: 216,
  SPLIT: 312,
  SPLIT_SUMMARY: 313,
};

const MESG_NUM_TO_KEY = Object.fromEntries(
  Object.entries(MESG_NUM).map(([snake, num]) => [
    num,
    `${snake.toLowerCase().replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase())}Mesgs`,
  ])
);

const ENUMS = {
  fileType: {
    1: "device",
    2: "settings",
    3: "sport",
    4: "activity",
    5: "workout",
    6: "course",
    7: "schedules",
    9: "weight",
    10: "totals",
    11: "goals",
    14: "bloodPressure",
    15: "monitoringA",
    20: "activitySummary",
    28: "monitoringDaily",
    32: "monitoringB",
    34: "segment",
    35: "segmentList",
    40: "exdConfiguration",
  },
  manufacturer: {
    1: "garmin",
    2: "garminFr405Antfs",
    3: "zephyr",
    4: "dayton",
    5: "idt",
    6: "srm",
    7: "quarq",
    8: "ibike",
    9: "saris",
    10: "sparkHk",
    11: "tanita",
    12: "echowell",
    13: "dynastreamOem",
    14: "nautilus",
    15: "dynastream",
    16: "timex",
    23: "suunto",
    29: "breakaway",
    32: "wahooFitness",
    38: "zwift",
    41: "bkool",
    71: "coros",
    76: "polar",
    89: "tacx",
    123: "polarElectro",
    255: "development",
    260: "coros",
    265: "strava",
    281: "hammerhead",
    289: "apple",
  },
  sport: {
    0: "generic",
    1: "running",
    2: "cycling",
    3: "transition",
    4: "fitnessEquipment",
    5: "swimming",
    6: "basketball",
    7: "soccer",
    8: "tennis",
    9: "americanFootball",
    10: "training",
    11: "walking",
    12: "crossCountrySkiing",
    13: "alpineSkiing",
    14: "snowboarding",
    15: "rowing",
    16: "mountaineering",
    17: "hiking",
    18: "multisport",
    19: "paddling",
    20: "flying",
    21: "eBiking",
    22: "motorcycling",
    23: "boating",
    24: "driving",
    25: "golf",
    26: "hangGliding",
    27: "horsebackRiding",
    28: "hunting",
    29: "fishing",
    30: "inlineSkating",
    31: "rockClimbing",
    32: "sailing",
    33: "iceSkating",
    34: "skyDiving",
    35: "snowshoeing",
    36: "snowmobiling",
    37: "standUpPaddleboarding",
    38: "surfing",
    39: "wakeboarding",
    40: "waterSkiing",
    41: "kayaking",
    42: "rafting",
    43: "windsurfing",
    44: "kitesurfing",
    45: "tactical",
    46: "jumpmaster",
    47: "boxing",
    48: "floorClimbing",
    53: "diving",
    62: "hiit",
    254: "all",
  },
  subSport: {
    0: "generic",
    1: "treadmill",
    2: "street",
    3: "trail",
    4: "track",
    5: "spin",
    6: "indoorCycling",
    7: "road",
    8: "mountain",
    9: "downhill",
    10: "recumbent",
    11: "cyclocross",
    12: "handCycling",
    13: "trackCycling",
    14: "indoorRowing",
    15: "elliptical",
    16: "stairClimbing",
    17: "lapSwimming",
    18: "openWater",
    19: "flexibilityTraining",
    20: "strengthTraining",
    21: "warmUp",
    22: "match",
    23: "exercise",
    24: "challenge",
    25: "indoorSkiing",
    26: "cardioTraining",
    27: "indoorWalking",
    28: "eBikeFitness",
    29: "bmx",
    30: "casualWalking",
    31: "speedWalking",
    32: "bikeToRunTransition",
    33: "runToBikeTransition",
    34: "swimToBikeTransition",
    35: "atv",
    36: "motocross",
    37: "backcountry",
    38: "resort",
    39: "rcDrone",
    40: "wingsuit",
    41: "whitewater",
    42: "skateSkiing",
    43: "yoga",
    44: "pilates",
    45: "indoorRunning",
    46: "gravelCycling",
    47: "eBikeMountain",
    48: "commuting",
    49: "mixedSurface",
    50: "navigate",
    51: "trackMe",
    52: "map",
    53: "singleGasDiving",
    54: "multiGasDiving",
    55: "gaugeDiving",
    56: "apneaDiving",
    57: "apneaHunting",
    58: "virtualActivity",
    59: "obstacle",
    254: "all",
  },
  event: {
    0: "timer",
    3: "workout",
    4: "workoutStep",
    5: "powerDown",
    6: "powerUp",
    7: "offCourse",
    8: "session",
    9: "lap",
    10: "coursePoint",
    11: "battery",
    12: "virtualPartnerPace",
    13: "hrHighAlert",
    14: "hrLowAlert",
    15: "speedHighAlert",
    16: "speedLowAlert",
    17: "cadHighAlert",
    18: "cadLowAlert",
    19: "powerHighAlert",
    20: "powerLowAlert",
    21: "recoveryHr",
    22: "batteryLow",
    23: "timeDurationAlert",
    24: "distanceDurationAlert",
    25: "calorieDurationAlert",
    26: "activity",
    27: "fitnessEquipment",
    28: "length",
    32: "userMarker",
    33: "sportPoint",
    36: "calibration",
    42: "frontGearChange",
    43: "rearGearChange",
    44: "riderPositionChange",
    45: "elevHighAlert",
    46: "elevLowAlert",
    47: "commTimeout",
  },
  eventType: {
    0: "start",
    1: "stop",
    2: "consecutiveDepreciated",
    3: "marker",
    4: "stopAll",
    5: "beginDepreciated",
    6: "endDepreciated",
    7: "endAllDepreciated",
    8: "stopDisable",
    9: "stopDisableAll",
  },
  activityType: {
    0: "manual",
    1: "autoMultiSport",
  },
  sessionTrigger: {
    0: "activityEnd",
    1: "manual",
    2: "autoMultiSport",
    3: "fitnessEquipment",
  },
  lapTrigger: {
    0: "manual",
    1: "time",
    2: "distance",
    3: "positionStart",
    4: "positionLap",
    5: "positionWaypoint",
    6: "positionMarked",
    7: "sessionEnd",
    8: "fitnessEquipment",
  },
  sourceType: {
    0: "ant",
    1: "antplus",
    2: "bluetooth",
    3: "bluetoothLowEnergy",
    4: "wifi",
    5: "local",
  },
};

const REVERSE_ENUMS = Object.fromEntries(
  Object.entries(ENUMS).map(([name, table]) => {
    const rev = {};
    for (const [k, v] of Object.entries(table)) {
      if (!(v in rev)) rev[v] = Number(k);
    }
    return [name, rev];
  })
);

// Standard field definitions: [fieldDefNum, name, baseType, scale, offset, kind]
// kind: "date" | "enum:<name>" | undefined
const MESSAGE_FIELDS = {
  [MESG_NUM.FILE_ID]: [
    [0, "type", BaseType.ENUM, 1, 0, "enum:fileType"],
    [1, "manufacturer", BaseType.UINT16, 1, 0, "enum:manufacturer"],
    [2, "product", BaseType.UINT16],
    [3, "serialNumber", BaseType.UINT32Z],
    [4, "timeCreated", BaseType.UINT32, 1, 0, "date"],
    [5, "number", BaseType.UINT16],
    [8, "productName", BaseType.STRING],
  ],
  [MESG_NUM.FILE_CREATOR]: [
    [0, "softwareVersion", BaseType.UINT16],
    [1, "hardwareVersion", BaseType.UINT8],
  ],
  [MESG_NUM.DEVICE_INFO]: [
    [253, "timestamp", BaseType.UINT32, 1, 0, "date"],
    [0, "deviceIndex", BaseType.UINT8],
    [1, "deviceType", BaseType.UINT8],
    [2, "manufacturer", BaseType.UINT16, 1, 0, "enum:manufacturer"],
    [3, "serialNumber", BaseType.UINT32Z],
    [4, "product", BaseType.UINT16],
    [5, "softwareVersion", BaseType.UINT16, 100, 0],
    [6, "hardwareVersion", BaseType.UINT8],
    [7, "cumOperatingTime", BaseType.UINT32],
    [10, "batteryVoltage", BaseType.UINT16, 256, 0],
    [11, "batteryStatus", BaseType.UINT8],
    [25, "sourceType", BaseType.ENUM, 1, 0, "enum:sourceType"],
    [27, "productName", BaseType.STRING],
  ],
  [MESG_NUM.SPORT]: [
    [0, "sport", BaseType.ENUM, 1, 0, "enum:sport"],
    [1, "subSport", BaseType.ENUM, 1, 0, "enum:subSport"],
    [3, "name", BaseType.STRING],
  ],
  [MESG_NUM.EVENT]: [
    [253, "timestamp", BaseType.UINT32, 1, 0, "date"],
    [0, "event", BaseType.ENUM, 1, 0, "enum:event"],
    [1, "eventType", BaseType.ENUM, 1, 0, "enum:eventType"],
    [2, "data16", BaseType.UINT16],
    [3, "data", BaseType.UINT32],
    [4, "eventGroup", BaseType.UINT8],
    [7, "score", BaseType.UINT16],
    [8, "opponentScore", BaseType.UINT16],
  ],
  [MESG_NUM.RECORD]: [
    [253, "timestamp", BaseType.UINT32, 1, 0, "date"],
    [0, "positionLat", BaseType.SINT32],
    [1, "positionLong", BaseType.SINT32],
    [2, "altitude", BaseType.UINT16, 5, 500],
    [3, "heartRate", BaseType.UINT8],
    [4, "cadence", BaseType.UINT8],
    [5, "distance", BaseType.UINT32, 100, 0],
    [6, "speed", BaseType.UINT16, 1000, 0],
    [7, "power", BaseType.UINT16],
    [9, "grade", BaseType.SINT16, 100, 0],
    [10, "resistance", BaseType.UINT8],
    [13, "temperature", BaseType.SINT8],
    [29, "accumulatedPower", BaseType.UINT32],
    [30, "leftRightBalance", BaseType.UINT8],
    [39, "verticalOscillation", BaseType.UINT16, 10, 0],
    [40, "stanceTimePercent", BaseType.UINT16, 100, 0],
    [41, "stanceTime", BaseType.UINT16, 10, 0],
    [42, "activityType", BaseType.ENUM],
    [53, "fractionalCadence", BaseType.UINT8, 128, 0],
    [73, "enhancedSpeed", BaseType.UINT32, 1000, 0],
    [78, "enhancedAltitude", BaseType.UINT32, 5, 500],
    [83, "verticalRatio", BaseType.UINT16, 100, 0],
    [84, "stanceTimeBalance", BaseType.UINT16, 100, 0],
    [85, "stepLength", BaseType.UINT16, 10, 0],
  ],
  [MESG_NUM.LAP]: [
    [253, "timestamp", BaseType.UINT32, 1, 0, "date"],
    [254, "messageIndex", BaseType.UINT16],
    [0, "event", BaseType.ENUM, 1, 0, "enum:event"],
    [1, "eventType", BaseType.ENUM, 1, 0, "enum:eventType"],
    [2, "startTime", BaseType.UINT32, 1, 0, "date"],
    [3, "startPositionLat", BaseType.SINT32],
    [4, "startPositionLong", BaseType.SINT32],
    [5, "endPositionLat", BaseType.SINT32],
    [6, "endPositionLong", BaseType.SINT32],
    [7, "totalElapsedTime", BaseType.UINT32, 1000, 0],
    [8, "totalTimerTime", BaseType.UINT32, 1000, 0],
    [9, "totalDistance", BaseType.UINT32, 100, 0],
    [10, "totalCycles", BaseType.UINT32],
    [11, "totalCalories", BaseType.UINT16],
    [12, "totalFatCalories", BaseType.UINT16],
    [13, "avgSpeed", BaseType.UINT16, 1000, 0],
    [14, "maxSpeed", BaseType.UINT16, 1000, 0],
    [15, "avgHeartRate", BaseType.UINT8],
    [16, "maxHeartRate", BaseType.UINT8],
    [17, "avgCadence", BaseType.UINT8],
    [18, "maxCadence", BaseType.UINT8],
    [19, "avgPower", BaseType.UINT16],
    [20, "maxPower", BaseType.UINT16],
    [21, "totalAscent", BaseType.UINT16],
    [22, "totalDescent", BaseType.UINT16],
    [23, "intensity", BaseType.ENUM],
    [24, "lapTrigger", BaseType.ENUM, 1, 0, "enum:lapTrigger"],
    [25, "sport", BaseType.ENUM, 1, 0, "enum:sport"],
    [39, "subSport", BaseType.ENUM, 1, 0, "enum:subSport"],
    [42, "normalizedPower", BaseType.UINT16],
    [52, "avgRunningCadence", BaseType.UINT8],
    [53, "maxRunningCadence", BaseType.UINT8],
    [110, "enhancedAvgSpeed", BaseType.UINT32, 1000, 0],
    [111, "enhancedMaxSpeed", BaseType.UINT32, 1000, 0],
    [112, "enhancedAvgAltitude", BaseType.UINT32, 5, 500],
    [113, "enhancedMinAltitude", BaseType.UINT32, 5, 500],
    [114, "enhancedMaxAltitude", BaseType.UINT32, 5, 500],
  ],
  [MESG_NUM.SESSION]: [
    [253, "timestamp", BaseType.UINT32, 1, 0, "date"],
    [254, "messageIndex", BaseType.UINT16],
    [0, "event", BaseType.ENUM, 1, 0, "enum:event"],
    [1, "eventType", BaseType.ENUM, 1, 0, "enum:eventType"],
    [2, "startTime", BaseType.UINT32, 1, 0, "date"],
    [3, "startPositionLat", BaseType.SINT32],
    [4, "startPositionLong", BaseType.SINT32],
    [5, "sport", BaseType.ENUM, 1, 0, "enum:sport"],
    [6, "subSport", BaseType.ENUM, 1, 0, "enum:subSport"],
    [7, "totalElapsedTime", BaseType.UINT32, 1000, 0],
    [8, "totalTimerTime", BaseType.UINT32, 1000, 0],
    [9, "totalDistance", BaseType.UINT32, 100, 0],
    [10, "totalCycles", BaseType.UINT32],
    [11, "totalCalories", BaseType.UINT16],
    [13, "totalFatCalories", BaseType.UINT16],
    [14, "avgSpeed", BaseType.UINT16, 1000, 0],
    [15, "maxSpeed", BaseType.UINT16, 1000, 0],
    [16, "avgHeartRate", BaseType.UINT8],
    [17, "maxHeartRate", BaseType.UINT8],
    [18, "avgCadence", BaseType.UINT8],
    [19, "maxCadence", BaseType.UINT8],
    [20, "avgPower", BaseType.UINT16],
    [21, "maxPower", BaseType.UINT16],
    [22, "totalAscent", BaseType.UINT16],
    [23, "totalDescent", BaseType.UINT16],
    [24, "totalTrainingEffect", BaseType.UINT8, 10, 0],
    [25, "firstLapIndex", BaseType.UINT16],
    [26, "numLaps", BaseType.UINT16],
    [28, "trigger", BaseType.ENUM, 1, 0, "enum:sessionTrigger"],
    [29, "necLat", BaseType.SINT32],
    [30, "necLong", BaseType.SINT32],
    [31, "swcLat", BaseType.SINT32],
    [32, "swcLong", BaseType.SINT32],
    [34, "normalizedPower", BaseType.UINT16],
    [35, "trainingStressScore", BaseType.UINT16, 10, 0],
    [36, "intensityFactor", BaseType.UINT16, 1000, 0],
    [41, "avgRunningCadence", BaseType.UINT8],
    [42, "maxRunningCadence", BaseType.UINT8],
    [48, "totalWork", BaseType.UINT32],
    [49, "avgAltitude", BaseType.UINT16, 5, 500],
    [50, "maxAltitude", BaseType.UINT16, 5, 500],
    [64, "minHeartRate", BaseType.UINT8],
    [71, "minAltitude", BaseType.UINT16, 5, 500],
    [124, "enhancedAvgSpeed", BaseType.UINT32, 1000, 0],
    [125, "enhancedMaxSpeed", BaseType.UINT32, 1000, 0],
    [126, "enhancedAvgAltitude", BaseType.UINT32, 5, 500],
    [127, "enhancedMinAltitude", BaseType.UINT32, 5, 500],
    [128, "enhancedMaxAltitude", BaseType.UINT32, 5, 500],
    [137, "totalAnaerobicTrainingEffect", BaseType.UINT8, 10, 0],
  ],
  [MESG_NUM.ACTIVITY]: [
    [253, "timestamp", BaseType.UINT32, 1, 0, "date"],
    [0, "totalTimerTime", BaseType.UINT32, 1000, 0],
    [1, "numSessions", BaseType.UINT16],
    [2, "type", BaseType.ENUM, 1, 0, "enum:activityType"],
    [3, "event", BaseType.ENUM, 1, 0, "enum:event"],
    [4, "eventType", BaseType.ENUM, 1, 0, "enum:eventType"],
    [5, "localTimestamp", BaseType.UINT32, 1, 0, "date"],
    [6, "eventGroup", BaseType.UINT8],
  ],
  [MESG_NUM.FIELD_DESCRIPTION]: [
    [0, "developerDataIndex", BaseType.UINT8],
    [1, "fieldDefinitionNumber", BaseType.UINT8],
    [2, "fitBaseTypeId", BaseType.UINT8],
    [3, "fieldName", BaseType.STRING],
    [8, "units", BaseType.STRING],
  ],
  [MESG_NUM.DEVELOPER_DATA_ID]: [
    [0, "applicationId", BaseType.BYTE],
    [1, "manufacturerId", BaseType.UINT16],
    [2, "developerDataIndex", BaseType.UINT8],
    [3, "applicationVersion", BaseType.UINT32],
  ],
};

// Build fast lookup maps per message number
const FIELD_BY_NUM = {};
const FIELD_BY_NAME = {};
for (const [mesgNumStr, defs] of Object.entries(MESSAGE_FIELDS)) {
  const mesgNum = Number(mesgNumStr);
  const byNum = new Map();
  const byName = new Map();
  for (const d of defs) {
    const entry = {
      num: d[0],
      name: d[1],
      baseType: d[2],
      scale: d[3] ?? 1,
      offset: d[4] ?? 0,
      kind: d[5] ?? null,
    };
    byNum.set(entry.num, entry);
    byName.set(entry.name, entry);
  }
  FIELD_BY_NUM[mesgNum] = byNum;
  FIELD_BY_NAME[mesgNum] = byName;
}

const Profile = {
  MesgNum: MESG_NUM,
};

class Stream {
  constructor(bytes) {
    this.bytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    this.position = 0;
  }

  static fromByteArray(arr) {
    if (arr instanceof ArrayBuffer) return new Stream(new Uint8Array(arr));
    if (ArrayBuffer.isView(arr)) {
      return new Stream(new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength));
    }
    return new Stream(arr);
  }

  get length() {
    return this.bytes.length;
  }

  reset() {
    this.position = 0;
  }

  readUInt8() {
    return this.bytes[this.position++];
  }

  slice(start, end) {
    return this.bytes.subarray(start, end);
  }
}

function readRawValue(view, offset, byteSize, baseType, littleEndian) {
  const info = BASE_TYPE_INFO[baseType];
  if (!info) return { value: undefined, valid: false };

  if (info.kind === "string") {
    let end = offset + byteSize;
    while (end > offset && view.getUint8(end - 1) === 0) end--;
    if (end <= offset) return { value: "", valid: false };
    const slice = new Uint8Array(view.buffer, view.byteOffset + offset, end - offset);
    const nullIdx = slice.indexOf(0);
    const clean = nullIdx >= 0 ? slice.subarray(0, nullIdx) : slice;
    return { value: new TextDecoder("utf-8").decode(clean), valid: true };
  }

  const count = Math.floor(byteSize / info.size);
  if (count <= 0) return { value: undefined, valid: false };

  const readOne = (pos) => {
    switch (baseType) {
      case BaseType.ENUM:
      case BaseType.UINT8:
      case BaseType.UINT8Z:
      case BaseType.BYTE:
        return view.getUint8(pos);
      case BaseType.SINT8:
        return view.getInt8(pos);
      case BaseType.UINT16:
      case BaseType.UINT16Z:
        return view.getUint16(pos, littleEndian);
      case BaseType.SINT16:
        return view.getInt16(pos, littleEndian);
      case BaseType.UINT32:
      case BaseType.UINT32Z:
        return view.getUint32(pos, littleEndian);
      case BaseType.SINT32:
        return view.getInt32(pos, littleEndian);
      case BaseType.FLOAT32:
        return view.getFloat32(pos, littleEndian);
      case BaseType.FLOAT64:
        return view.getFloat64(pos, littleEndian);
      case BaseType.SINT64:
        return view.getBigInt64(pos, littleEndian);
      case BaseType.UINT64:
      case BaseType.UINT64Z:
        return view.getBigUint64(pos, littleEndian);
      default:
        return undefined;
    }
  };

  if (count === 1) {
    const val = readOne(offset);
    const invalid =
      info.kind === "float32" || info.kind === "float64"
        ? !Number.isFinite(val)
        : val === info.invalid;
    return { value: val, valid: !invalid };
  }

  const arr = [];
  let anyValid = false;
  for (let i = 0; i < count; i++) {
    const val = readOne(offset + i * info.size);
    const invalid =
      info.kind === "float32" || info.kind === "float64"
        ? !Number.isFinite(val)
        : val === info.invalid;
    arr.push(invalid ? null : val);
    if (!invalid) anyValid = true;
  }
  return { value: arr, valid: anyValid };
}

function convertDecodedValue(raw, fieldDef, options) {
  if (!fieldDef) return raw;
  if (fieldDef.kind === "date") {
    if (typeof raw !== "number") return raw;
    return options.convertDateTimesToDates ? new Date(FIT_EPOCH_MS + raw * 1000) : raw;
  }
  if (fieldDef.kind && fieldDef.kind.startsWith("enum:")) {
    if (options.convertTypesToStrings) {
      const enumName = fieldDef.kind.slice(5);
      const table = ENUMS[enumName];
      if (table && raw in table) return table[raw];
    }
    return raw;
  }
  if (typeof raw === "number" && (fieldDef.scale !== 1 || fieldDef.offset !== 0)) {
    return raw / fieldDef.scale - fieldDef.offset;
  }
  return raw;
}

class Decoder {
  constructor(stream) {
    this.stream = stream instanceof Stream ? stream : Stream.fromByteArray(stream);
    this.bytes = this.stream.bytes;
  }

  isFIT() {
    if (this.bytes.length < 12) return false;
    const headerSize = this.bytes[0];
    if (headerSize !== 12 && headerSize !== 14) return false;
    if (this.bytes.length < headerSize) return false;
    return (
      this.bytes[8] === 0x2e && // '.'
      this.bytes[9] === 0x46 && // 'F'
      this.bytes[10] === 0x49 && // 'I'
      this.bytes[11] === 0x54 // 'T'
    );
  }

  checkIntegrity() {
    if (!this.isFIT()) return false;
    const view = new DataView(this.bytes.buffer, this.bytes.byteOffset, this.bytes.byteLength);
    const headerSize = this.bytes[0];
    const dataSize = view.getUint32(4, true);
    if (headerSize === 14) {
      const headerCrc = view.getUint16(12, true);
      if (headerCrc !== 0 && crc16(this.bytes, 0, 12) !== headerCrc) {
        return false;
      }
    }
    const totalExpected = headerSize + dataSize + 2;
    if (this.bytes.length < totalExpected) return false;
    const fileCrc = view.getUint16(headerSize + dataSize, true);
    return crc16(this.bytes, 0, headerSize + dataSize) === fileCrc;
  }

  read(opts = {}) {
    const options = {
      convertTypesToStrings: opts.convertTypesToStrings ?? true,
      convertDateTimesToDates: opts.convertDateTimesToDates ?? true,
      includeUnknownData: opts.includeUnknownData ?? false,
    };
    const messages = {};
    const errors = [];

    if (!this.isFIT()) {
      errors.push("Not a valid FIT file.");
      return { messages, errors };
    }

    const bytes = this.bytes;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const headerSize = bytes[0];
    const dataSize = view.getUint32(4, true);
    const dataEnd = Math.min(bytes.length, headerSize + dataSize);
    if (bytes.length < headerSize + dataSize + 2) {
      errors.push("FIT file is truncated.");
    }

    const definitions = new Array(16).fill(null);
    let lastTimestamp = 0;
    let pos = headerSize;

    while (pos < dataEnd) {
      const header = bytes[pos++];
      const isCompressed = (header & 0x80) !== 0;

      if (isCompressed) {
        const localMesgNum = (header >> 5) & 0x03;
        const timeOffset = header & 0x1f;
        const def = definitions[localMesgNum];
        if (!def) {
          errors.push(`Compressed timestamp message references undefined local mesg ${localMesgNum}.`);
          break;
        }
        const delta = (timeOffset - (lastTimestamp & 0x1f)) & 0x1f;
        lastTimestamp += delta;
        const parsed = this.#readDataMessage(view, pos, dataEnd, def, options, errors, lastTimestamp);
        if (parsed == null) break;
        pos = parsed.nextPos;
        this.#pushMessage(messages, def.globalMesgNum, parsed.msg);
        continue;
      }

      const isDefinition = (header & 0x40) !== 0;
      const hasDevData = (header & 0x20) !== 0;
      const localMesgNum = header & 0x0f;

      if (isDefinition) {
        if (pos + 5 > dataEnd) {
          errors.push("Truncated FIT definition message.");
          break;
        }
        pos++; // reserved
        const arch = bytes[pos++];
        const littleEndian = arch === 0;
        const globalMesgNum = view.getUint16(pos, littleEndian);
        pos += 2;
        const numFields = bytes[pos++];
        if (pos + numFields * 3 > dataEnd) {
          errors.push("Truncated FIT field definitions.");
          break;
        }
        const fields = [];
        for (let i = 0; i < numFields; i++) {
          fields.push({
            num: bytes[pos++],
            size: bytes[pos++],
            baseType: bytes[pos++],
          });
        }
        const devFields = [];
        if (hasDevData) {
          if (pos >= dataEnd) {
            errors.push("Truncated FIT developer field count.");
            break;
          }
          const numDevFields = bytes[pos++];
          if (pos + numDevFields * 3 > dataEnd) {
            errors.push("Truncated FIT developer field definitions.");
            break;
          }
          for (let i = 0; i < numDevFields; i++) {
            devFields.push({
              num: bytes[pos++],
              size: bytes[pos++],
              devDataIndex: bytes[pos++],
            });
          }
        }
        definitions[localMesgNum] = {
          globalMesgNum,
          littleEndian,
          fields,
          devFields,
        };
      } else {
        const def = definitions[localMesgNum];
        if (!def) {
          errors.push(`Data message references undefined local mesg ${localMesgNum}.`);
          break;
        }
        const parsed = this.#readDataMessage(view, pos, dataEnd, def, options, errors, null);
        if (parsed == null) break;
        pos = parsed.nextPos;
        if (typeof parsed.rawTimestamp === "number") {
          lastTimestamp = parsed.rawTimestamp;
        }
        this.#pushMessage(messages, def.globalMesgNum, parsed.msg);
      }
    }

    return { messages, errors };
  }

  #readDataMessage(view, pos, dataEnd, def, options, errors, compressedTimestamp) {
    const fieldMap = FIELD_BY_NUM[def.globalMesgNum];
    const msg = {};
    let rawTimestamp = null;

    if (compressedTimestamp != null) {
      rawTimestamp = compressedTimestamp;
      msg.timestamp = options.convertDateTimesToDates
        ? new Date(FIT_EPOCH_MS + compressedTimestamp * 1000)
        : compressedTimestamp;
    }

    for (const f of def.fields) {
      if (pos + f.size > dataEnd) {
        errors.push("Truncated FIT data message.");
        return null;
      }
      const { value, valid } = readRawValue(view, pos, f.size, f.baseType, def.littleEndian);
      pos += f.size;
      if (!valid) continue;

      const fdef = fieldMap ? fieldMap.get(f.num) : null;
      if (fdef) {
        if (f.num === 253 && typeof value === "number") {
          rawTimestamp = value;
        }
        msg[fdef.name] = convertDecodedValue(value, fdef, options);
      } else if (options.includeUnknownData) {
        msg[f.num] = value;
      }
    }

    if (def.devFields.length > 0) {
      const devOut = {};
      for (const df of def.devFields) {
        if (pos + df.size > dataEnd) {
          errors.push("Truncated FIT developer data field.");
          return null;
        }
        devOut[`${df.devDataIndex}_${df.num}`] = Array.from(
          this.bytes.subarray(pos, pos + df.size)
        );
        pos += df.size;
      }
      msg.developerFields = devOut;
    }

    return { nextPos: pos, msg, rawTimestamp };
  }

  #pushMessage(messages, globalMesgNum, msg) {
    const key = MESG_NUM_TO_KEY[globalMesgNum] || String(globalMesgNum);
    if (!messages[key]) messages[key] = [];
    messages[key].push(msg);
  }
}

class GrowableBuffer {
  constructor(initial = 4096) {
    this.buf = new Uint8Array(initial);
    this.view = new DataView(this.buf.buffer);
    this.length = 0;
  }

  ensure(extra) {
    if (this.length + extra <= this.buf.length) return;
    let next = this.buf.length * 2;
    while (next < this.length + extra) next *= 2;
    const grown = new Uint8Array(next);
    grown.set(this.buf.subarray(0, this.length));
    this.buf = grown;
    this.view = new DataView(this.buf.buffer);
  }

  writeUInt8(v) {
    this.ensure(1);
    this.buf[this.length++] = v & 0xff;
  }

  writeInt8(v) {
    this.ensure(1);
    this.view.setInt8(this.length++, v);
  }

  writeUInt16LE(v) {
    this.ensure(2);
    this.view.setUint16(this.length, v, true);
    this.length += 2;
  }

  writeInt16LE(v) {
    this.ensure(2);
    this.view.setInt16(this.length, v, true);
    this.length += 2;
  }

  writeUInt32LE(v) {
    this.ensure(4);
    this.view.setUint32(this.length, v >>> 0, true);
    this.length += 4;
  }

  writeInt32LE(v) {
    this.ensure(4);
    this.view.setInt32(this.length, v | 0, true);
    this.length += 4;
  }

  writeFloat32LE(v) {
    this.ensure(4);
    this.view.setFloat32(this.length, v, true);
    this.length += 4;
  }

  writeFloat64LE(v) {
    this.ensure(8);
    this.view.setFloat64(this.length, v, true);
    this.length += 8;
  }

  writeBigInt64LE(v) {
    this.ensure(8);
    this.view.setBigInt64(this.length, BigInt(v), true);
    this.length += 8;
  }

  writeBigUint64LE(v) {
    this.ensure(8);
    this.view.setBigUint64(this.length, BigInt(v), true);
    this.length += 8;
  }

  writeBytes(bytes) {
    this.ensure(bytes.length);
    this.buf.set(bytes, this.length);
    this.length += bytes.length;
  }

  toUint8Array() {
    return this.buf.slice(0, this.length);
  }
}

const textEncoder = new TextEncoder();

function encodeFieldValue(value, fdef) {
  const info = BASE_TYPE_INFO[fdef.baseType];
  if (fdef.baseType === BaseType.STRING) {
    const raw = textEncoder.encode(String(value ?? ""));
    const out = new Uint8Array(raw.length + 1);
    out.set(raw, 0);
    out[raw.length] = 0;
    return { kind: "bytes", bytes: out, size: out.length };
  }

  let v = value;
  if (fdef.kind === "date") {
    if (v instanceof Date) {
      v = Math.round((v.getTime() - FIT_EPOCH_MS) / 1000);
    } else if (typeof v !== "number") {
      return null;
    }
  } else if (fdef.kind && fdef.kind.startsWith("enum:")) {
    if (typeof v === "string") {
      const enumName = fdef.kind.slice(5);
      const rev = REVERSE_ENUMS[enumName];
      if (!rev || !(v in rev)) return null;
      v = rev[v];
    } else if (typeof v !== "number") {
      return null;
    }
  } else if (typeof v === "number") {
    if (!Number.isFinite(v)) return null;
    if (fdef.scale !== 1 || fdef.offset !== 0) {
      const scaled = (v + fdef.offset) * fdef.scale;
      v = info.kind === "float32" || info.kind === "float64" ? scaled : Math.round(scaled);
    }
  } else if (typeof v === "bigint") {
    // keep bigint
  } else if (v instanceof Uint8Array || Array.isArray(v)) {
    const bytes = v instanceof Uint8Array ? v : Uint8Array.from(v);
    return { kind: "bytes", bytes, size: bytes.length };
  } else {
    return null;
  }

  if (typeof v === "number") {
    switch (fdef.baseType) {
      case BaseType.ENUM:
      case BaseType.UINT8:
      case BaseType.UINT8Z:
      case BaseType.BYTE:
        v = Math.max(0, Math.min(0xfe, Math.round(v)));
        break;
      case BaseType.SINT8:
        v = Math.max(-128, Math.min(126, Math.round(v)));
        break;
      case BaseType.UINT16:
      case BaseType.UINT16Z:
        v = Math.max(0, Math.min(0xfffe, Math.round(v)));
        break;
      case BaseType.SINT16:
        v = Math.max(-32768, Math.min(32766, Math.round(v)));
        break;
      case BaseType.UINT32:
      case BaseType.UINT32Z:
        v = Math.max(0, Math.min(0xfffffffe, Math.round(v)));
        break;
      case BaseType.SINT32:
        v = Math.max(-2147483648, Math.min(2147483646, Math.round(v)));
        break;
      default:
        break;
    }
  }

  return { kind: "scalar", value: v, baseType: fdef.baseType, size: info.size };
}

class Encoder {
  constructor() {
    this.out = new GrowableBuffer();
    // Reserve 14-byte header
    for (let i = 0; i < 14; i++) this.out.writeUInt8(0);
    this.localDefs = new Map(); // sig -> localMesgNum
    this.nextLocal = 0;
  }

  writeMesg(mesg) {
    if (!mesg || typeof mesg !== "object") return this;
    const mesgNum = mesg.mesgNum;
    if (typeof mesgNum !== "number") {
      throw new Error("Encoder.writeMesg requires a numeric mesgNum.");
    }
    const byName = FIELD_BY_NAME[mesgNum];
    if (!byName) {
      throw new Error(`Unsupported FIT message number: ${mesgNum}`);
    }

    const encodedFields = [];
    for (const [key, val] of Object.entries(mesg)) {
      if (key === "mesgNum" || val == null) continue;
      const fdef = byName.get(key);
      if (!fdef) continue;
      const enc = encodeFieldValue(val, fdef);
      if (!enc) continue;
      encodedFields.push({ num: fdef.num, enc });
    }

    if (encodedFields.length === 0) return this;

    // Sort for deterministic definition signatures
    encodedFields.sort((a, b) => a.num - b.num);

    const sig = `${mesgNum}|${encodedFields.map((f) => `${f.num}:${f.enc.size}:${f.enc.baseType ?? BaseType.STRING}`).join(",")}`;
    let localNum = this.localDefs.get(sig);

    if (localNum == null) {
      localNum = this.nextLocal;
      this.nextLocal = (this.nextLocal + 1) & 0x0f;
      // Remove any old signature using this local slot
      for (const [k, v] of this.localDefs.entries()) {
        if (v === localNum) {
          this.localDefs.delete(k);
          break;
        }
      }
      this.localDefs.set(sig, localNum);

      // Write definition header (little-endian)
      this.out.writeUInt8(0x40 | localNum);
      this.out.writeUInt8(0); // reserved
      this.out.writeUInt8(0); // arch: little endian
      this.out.writeUInt16LE(mesgNum);
      this.out.writeUInt8(encodedFields.length);
      for (const f of encodedFields) {
        this.out.writeUInt8(f.num);
        this.out.writeUInt8(f.enc.size);
        this.out.writeUInt8(f.enc.baseType ?? BaseType.STRING);
      }
    }

    // Write data header
    this.out.writeUInt8(localNum);
    for (const f of encodedFields) {
      const e = f.enc;
      if (e.kind === "bytes") {
        this.out.writeBytes(e.bytes);
        continue;
      }
      switch (e.baseType) {
        case BaseType.ENUM:
        case BaseType.UINT8:
        case BaseType.UINT8Z:
        case BaseType.BYTE:
          this.out.writeUInt8(e.value);
          break;
        case BaseType.SINT8:
          this.out.writeInt8(e.value);
          break;
        case BaseType.UINT16:
        case BaseType.UINT16Z:
          this.out.writeUInt16LE(e.value);
          break;
        case BaseType.SINT16:
          this.out.writeInt16LE(e.value);
          break;
        case BaseType.UINT32:
        case BaseType.UINT32Z:
          this.out.writeUInt32LE(e.value);
          break;
        case BaseType.SINT32:
          this.out.writeInt32LE(e.value);
          break;
        case BaseType.FLOAT32:
          this.out.writeFloat32LE(e.value);
          break;
        case BaseType.FLOAT64:
          this.out.writeFloat64LE(e.value);
          break;
        case BaseType.SINT64:
          this.out.writeBigInt64LE(e.value);
          break;
        case BaseType.UINT64:
        case BaseType.UINT64Z:
          this.out.writeBigUint64LE(e.value);
          break;
        default:
          break;
      }
    }
    return this;
  }

  close() {
    const dataSize = this.out.length - 14;
    const header = new Uint8Array(14);
    const hv = new DataView(header.buffer);
    hv.setUint8(0, 14); // header size
    hv.setUint8(1, 0x20); // protocol version 2.0
    hv.setUint16(2, 21141, true); // profile version 21.141
    hv.setUint32(4, dataSize, true);
    hv.setUint8(8, 0x2e); // '.'
    hv.setUint8(9, 0x46); // 'F'
    hv.setUint8(10, 0x49); // 'I'
    hv.setUint8(11, 0x54); // 'T'
    hv.setUint16(12, crc16(header, 0, 12), true);
    this.out.buf.set(header, 0);

    const fileCrc = crc16(this.out.buf, 0, this.out.length);
    this.out.writeUInt16LE(fileCrc);
    return this.out.toUint8Array();
  }
}

export { Decoder, Encoder, Profile, Stream };
