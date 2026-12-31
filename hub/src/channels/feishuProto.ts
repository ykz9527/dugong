/**
 * Minimal zero-dependency protobuf encoder/decoder for Feishu/Lark WebSocket
 * long-connection frames (`pbbp2.Frame`).
 *
 * Schema (matches `@larksuiteoapi/node-sdk` ws-client `pbbp2.proto`):
 *   message Header {
 *     required string key = 1;
 *     required string value = 2;
 *   }
 *   message Frame {
 *     required uint64 SeqID = 1;
 *     required uint64 LogID = 2;
 *     required int32 service = 3;
 *     required int32 method = 4;        // 0 = CONTROL, 1 = DATA
 *     repeated Header headers = 5;
 *     optional string payload_encoding = 6;
 *     optional string payload_type = 7;
 *     optional bytes payload = 8;
 *     optional string LogIDNew = 9;
 *   }
 */

export const FEISHU_FRAME_METHOD_CONTROL = 0
export const FEISHU_FRAME_METHOD_DATA = 1

type FeishuFrameHeader = {
    key: string
    value: string
}

export type FeishuFrame = {
    seqId: bigint
    logId: bigint
    service: number
    method: number
    headers: FeishuFrameHeader[]
    payloadEncoding?: string
    payloadType?: string
    payload?: Uint8Array
    logIdNew?: string
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

function writeVarint(out: number[], value: bigint): void {
    let v = value & 0xffff_ffff_ffff_ffffn
    while (v >= 0x80n) {
        out.push(Number((v & 0x7fn) | 0x80n))
        v >>= 7n
    }
    out.push(Number(v))
}

function writeInt32Varint(out: number[], value: number): void {
    // Protobuf int32 negative values are encoded as 64-bit two's complement varints.
    writeVarint(out, BigInt.asUintN(64, BigInt(Math.trunc(value))))
}

function writeTag(out: number[], fieldNumber: number, wireType: number): void {
    writeVarint(out, BigInt((fieldNumber << 3) | wireType))
}

function writeBytesField(out: number[], fieldNumber: number, bytes: Uint8Array): void {
    writeTag(out, fieldNumber, 2)
    writeVarint(out, BigInt(bytes.byteLength))
    for (let i = 0; i < bytes.byteLength; i += 1) {
        out.push(bytes[i])
    }
}

function writeStringField(out: number[], fieldNumber: number, value: string): void {
    writeBytesField(out, fieldNumber, textEncoder.encode(value))
}

function encodeHeader(header: FeishuFrameHeader): Uint8Array {
    const out: number[] = []
    writeStringField(out, 1, header.key)
    writeStringField(out, 2, header.value)
    return new Uint8Array(out)
}

export function encodeFeishuFrame(frame: FeishuFrame): Uint8Array {
    const out: number[] = []
    writeTag(out, 1, 0)
    writeVarint(out, frame.seqId)

    writeTag(out, 2, 0)
    writeVarint(out, frame.logId)

    writeTag(out, 3, 0)
    writeInt32Varint(out, frame.service)

    writeTag(out, 4, 0)
    writeInt32Varint(out, frame.method)

    for (const header of frame.headers) {
        writeBytesField(out, 5, encodeHeader(header))
    }

    if (frame.payloadEncoding !== undefined) {
        writeStringField(out, 6, frame.payloadEncoding)
    }
    if (frame.payloadType !== undefined) {
        writeStringField(out, 7, frame.payloadType)
    }
    if (frame.payload !== undefined) {
        writeBytesField(out, 8, frame.payload)
    }
    if (frame.logIdNew !== undefined) {
        writeStringField(out, 9, frame.logIdNew)
    }

    return new Uint8Array(out)
}

type Cursor = { buf: Uint8Array; offset: number }

function readVarint(cursor: Cursor): bigint {
    let result = 0n
    let shift = 0n
    while (cursor.offset < cursor.buf.byteLength) {
        const byte = cursor.buf[cursor.offset++]
        result |= BigInt(byte & 0x7f) << shift
        if ((byte & 0x80) === 0) {
            return result
        }
        shift += 7n
        if (shift > 63n) {
            throw new Error('Malformed protobuf varint')
        }
    }
    throw new Error('Unexpected EOF reading protobuf varint')
}

function readLengthDelimited(cursor: Cursor): Uint8Array {
    const len = Number(readVarint(cursor))
    if (!Number.isSafeInteger(len) || len < 0 || cursor.offset + len > cursor.buf.byteLength) {
        throw new Error('Malformed protobuf length-delimited field')
    }
    const slice = cursor.buf.subarray(cursor.offset, cursor.offset + len)
    cursor.offset += len
    return slice
}

function skipField(cursor: Cursor, wireType: number): void {
    if (wireType === 0) {
        readVarint(cursor)
    } else if (wireType === 1) {
        cursor.offset += 8
    } else if (wireType === 2) {
        readLengthDelimited(cursor)
    } else if (wireType === 5) {
        cursor.offset += 4
    } else {
        throw new Error(`Unsupported protobuf wire type ${wireType}`)
    }
    if (cursor.offset > cursor.buf.byteLength) {
        throw new Error('Unexpected EOF skipping protobuf field')
    }
}

function decodeHeader(buf: Uint8Array): FeishuFrameHeader {
    const cursor: Cursor = { buf, offset: 0 }
    let key = ''
    let value = ''
    while (cursor.offset < buf.byteLength) {
        const tag = Number(readVarint(cursor))
        const fieldNumber = tag >>> 3
        const wireType = tag & 0x7
        if (fieldNumber === 1 && wireType === 2) {
            key = textDecoder.decode(readLengthDelimited(cursor))
        } else if (fieldNumber === 2 && wireType === 2) {
            value = textDecoder.decode(readLengthDelimited(cursor))
        } else {
            skipField(cursor, wireType)
        }
    }
    return { key, value }
}

export function decodeFeishuFrame(buf: Uint8Array): FeishuFrame {
    const cursor: Cursor = { buf, offset: 0 }
    let seqId = 0n
    let logId = 0n
    let service = 0
    let method = 0
    const headers: FeishuFrameHeader[] = []
    let payloadEncoding: string | undefined
    let payloadType: string | undefined
    let payload: Uint8Array | undefined
    let logIdNew: string | undefined

    while (cursor.offset < buf.byteLength) {
        const tag = Number(readVarint(cursor))
        const fieldNumber = tag >>> 3
        const wireType = tag & 0x7
        if (fieldNumber === 1 && wireType === 0) {
            seqId = readVarint(cursor)
        } else if (fieldNumber === 2 && wireType === 0) {
            logId = readVarint(cursor)
        } else if (fieldNumber === 3 && wireType === 0) {
            service = Number(BigInt.asIntN(32, readVarint(cursor)))
        } else if (fieldNumber === 4 && wireType === 0) {
            method = Number(BigInt.asIntN(32, readVarint(cursor)))
        } else if (fieldNumber === 5 && wireType === 2) {
            headers.push(decodeHeader(readLengthDelimited(cursor)))
        } else if (fieldNumber === 6 && wireType === 2) {
            payloadEncoding = textDecoder.decode(readLengthDelimited(cursor))
        } else if (fieldNumber === 7 && wireType === 2) {
            payloadType = textDecoder.decode(readLengthDelimited(cursor))
        } else if (fieldNumber === 8 && wireType === 2) {
            payload = new Uint8Array(readLengthDelimited(cursor))
        } else if (fieldNumber === 9 && wireType === 2) {
            logIdNew = textDecoder.decode(readLengthDelimited(cursor))
        } else {
            skipField(cursor, wireType)
        }
    }

    return {
        seqId,
        logId,
        service,
        method,
        headers,
        ...(payloadEncoding !== undefined ? { payloadEncoding } : {}),
        ...(payloadType !== undefined ? { payloadType } : {}),
        ...(payload !== undefined ? { payload } : {}),
        ...(logIdNew !== undefined ? { logIdNew } : {})
    }
}

export function getFeishuHeader(frame: FeishuFrame, key: string): string | undefined {
    return frame.headers.find((h) => h.key === key)?.value
}
