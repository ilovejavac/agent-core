const DEFAULT_WORKER_ID = "0";

const EPOCH = 1542452400000n;
const WORKER_ID_BITS = 4n;
const RANDOM_BITS = 4n;
const SEQUENCE_BITS = 12n;
const MAX_WORKER_ID = Number((1n << WORKER_ID_BITS) - 1n);
const RANDOM_MASK = (1n << RANDOM_BITS) - 1n;
const SEQUENCE_MASK = (1n << SEQUENCE_BITS) - 1n;
const MAX_LONG = (1n << 63n) - 1n;
const CHARS_36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const CHARS_52 = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const CHARS_62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";

const nowMs = (): number => typeof Temporal !== "undefined"
    ? Temporal.Now.instant().epochMilliseconds
    : Date.now()

function createIdWorker() {
    const { process } = globalThis as typeof globalThis & { process?: { env?: { WORKER_ID?: string } } };
    const configuredWorkerId = process?.env?.WORKER_ID?.trim() ?? DEFAULT_WORKER_ID;
    const workerId = Number(configuredWorkerId);
    if (!/^\d+$/.test(configuredWorkerId) || workerId > MAX_WORKER_ID) {
        throw new RangeError(`WORKER_ID must be an integer between 0 and ${MAX_WORKER_ID}`);
    }

    const workerBits = BigInt(workerId) << (RANDOM_BITS + SEQUENCE_BITS);
    let random = BigInt(Math.floor(Math.random() * Number(RANDOM_MASK + 1n)));
    let sequence = 0n;
    let lastTimestamp = -1;

    function nextID(): bigint {
        let timestamp = nowMs();

        if (timestamp === lastTimestamp) {
            sequence = (sequence + 1n) & SEQUENCE_MASK;
            if (sequence === 0n) {
                timestamp = untilNextMillis(lastTimestamp);
            }
        } else {
            sequence = 0n;
        }

        if (timestamp < lastTimestamp) {
            random = (random + 1n) & RANDOM_MASK;
            timestamp = untilNextMillis(lastTimestamp);
            sequence = 0n;
        }

        lastTimestamp = timestamp;

        const timestampBits = (BigInt(timestamp) - EPOCH) << (WORKER_ID_BITS + RANDOM_BITS + SEQUENCE_BITS);
        const randomBits = random << SEQUENCE_BITS;
        return BigInt.asIntN(64, timestampBits | workerBits | randomBits | sequence);
    }

    const intEncoder = Object.freeze({
        encode36(value: bigint, minLen = 0): string {
            return encode(value, CHARS_36, minLen);
        },
        decode36(encoded: string): bigint {
            return decode(encoded, CHARS_36);
        },
        encode52(value: bigint, minLen = 0): string {
            return encode(value, CHARS_52, minLen);
        },
        decode52(encoded: string): bigint {
            return decode(encoded, CHARS_52);
        },
        encode62(value: bigint, minLen = 0): string {
            return encode(value, CHARS_62, minLen);
        },
        decode62(encoded: string): bigint {
            return decode(encoded, CHARS_62);
        },
    });

    return Object.freeze({
        nextID,
        newId(): string {
            return intEncoder.encode36(nextID());
        },
        intEncoder,
    });
}

function untilNextMillis(last: number): number {
    let timestamp = nowMs();
    while (timestamp <= last) {
        timestamp = nowMs();
    }
    return timestamp;
}

function encode(value: bigint, alphabet: string, minLen: number): string {
    if (value < 0n || value > MAX_LONG) {
        throw new RangeError("value must be a non-negative signed 64-bit integer");
    }

    if (alphabet === CHARS_36) {
        return value.toString(36).padStart(minLen, "0");
    }
    const base = BigInt(alphabet.length);
    let remaining = value;
    let encoded = "";
    do {
        const digit = Number(remaining % base);
        encoded = alphabet.charAt(digit) + encoded;
        remaining /= base;
    } while (remaining > 0n);

    return encoded.padStart(minLen, alphabet.charAt(0));
}

function decode(encoded: string, alphabet: string): bigint {
    if (!encoded) {
        throw new RangeError("encoded value must not be empty");
    }

    const base = BigInt(alphabet.length);
    let decoded = 0n;
    const trimmed = encoded.replace(/^[\x00-\x20]+|[\x00-\x20]+$/g, "");
    for (const character of trimmed) {
        const digit = alphabet.indexOf(character);
        if (digit === -1) {
            throw new RangeError(`invalid encoded character: ${character}`);
        }
        decoded = BigInt.asIntN(64, decoded * base + BigInt(digit));
    }
    return decoded;
}

const singletonKey = Symbol.for("com.dev.lib.entity.id.idWorker");
const scope = globalThis as typeof globalThis & { [singletonKey]?: ReturnType<typeof createIdWorker> };

export const idWorker = (scope[singletonKey] ??= createIdWorker());
