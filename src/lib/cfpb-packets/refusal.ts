import { NextResponse } from 'next/server';
import { disputeRefusalResponse } from '@/lib/disputes/create-and-submit';
import { CfpbPacketRefusedError } from './store';

/** The response for a refused CFPB packet: 422 for an unsupported enclosure, 409 for the rest and for the submission gate. */
export function cfpbRefusalResponse(error: unknown): NextResponse | null {
  if (error instanceof CfpbPacketRefusedError) {
    return NextResponse.json(
      { error: error.message, code: error.code, reason: error.reason },
      { status: error.code === 'UNSUPPORTED_ENCLOSURE_FORMAT' ? 422 : 409 },
    );
  }
  return disputeRefusalResponse(error);
}
