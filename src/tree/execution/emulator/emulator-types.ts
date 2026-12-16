/**
 * Venue-agnostic order emulation contracts for paper/backtest execution (ADR-001).
 * Pure domain types with zero I/O or ambient clock access.
 */

export type EmulatedOrderType = 'STOP_MARKET' | 'STOP_LIMIT' | 'TRAILING_STOP';

export type EmulatedOrderSide = 'BUY' | 'SELL';

export type EmulatedContingencyType = 'NONE' | 'OCO' | 'OTO';

export type EmulatedOrderStatus = 'WAITING_PARENT' | 'ACTIVE' | 'TRIGGERED' | 'CANCELLED';

export type VenueReleaseOrderType = 'MARKET' | 'LIMIT';

export interface RegisterEmulatedOrderInput {
  readonly emulatedOrderId: string;
  readonly symbol: string;
  readonly side: EmulatedOrderSide;
  readonly orderType: EmulatedOrderType;
  readonly quantity: number;
  readonly triggerPrice?: number;
  readonly limitPrice?: number;
  readonly trailingOffsetBps?: number;
  readonly trailingOffsetAbs?: number;
  readonly contingencyType?: EmulatedContingencyType;
  readonly linkedGroupId?: string;
  readonly parentOrderId?: string;
  readonly reduceOnly?: boolean;
  readonly createdAtMs: number;
}

export interface EmulatedOrder {
  readonly emulatedOrderId: string;
  readonly symbol: string;
  readonly side: EmulatedOrderSide;
  readonly orderType: EmulatedOrderType;
  readonly quantity: number;
  readonly triggerPrice: number | undefined;
  readonly limitPrice: number | undefined;
  readonly trailingOffsetBps: number | undefined;
  readonly trailingOffsetAbs: number | undefined;
  readonly watermarkPrice: number | undefined;
  readonly contingencyType: EmulatedContingencyType;
  readonly linkedGroupId: string | undefined;
  readonly parentOrderId: string | undefined;
  readonly reduceOnly: boolean;
  readonly status: EmulatedOrderStatus;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

export interface VenueReleaseOrderPayload {
  readonly emulatedOrderId: string;
  readonly symbol: string;
  readonly side: EmulatedOrderSide;
  readonly orderType: VenueReleaseOrderType;
  readonly quantity: number;
  readonly limitPrice?: number;
  readonly triggerPrice: number;
  readonly reduceOnly: boolean;
  readonly triggeredAtMs: number;
}

export interface ReleaseToVenueAction {
  readonly action: 'RELEASE_TO_VENUE';
  readonly emulatedOrderId: string;
  readonly order: VenueReleaseOrderPayload;
}

export interface CancelSiblingAction {
  readonly action: 'CANCEL_SIBLING';
  readonly emulatedOrderId: string;
  readonly linkedGroupId: string;
  readonly triggeredByOrderId: string;
  readonly cancelledAtMs: number;
}

export type EmulatedTriggerAction = ReleaseToVenueAction | CancelSiblingAction;
