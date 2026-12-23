import mongoose, { Document, Schema, Types } from 'mongoose';

export type OrderStatus =
  | 'pending'
  | 'confirmed'
  | 'shipped'
  | 'delivered'
  | 'cancelled'
  | 'refunded';
export type OrderPaymentStatus = 'unpaid' | 'paid' | 'failed' | 'refunded';
export type ReturnStage =
  | 'none'
  | 'requested'
  | 'return_shipped'
  | 'return_received'
  | 'completed';

export interface IShippingAddress {
  fullName: string;
  phone: string;
  street: string;
  area: string;
  city: string;
  notes?: string;
}

export interface IOrderTimelineEntry {
  status: string;
  note: string;
  at: Date;
}

export interface IOrder extends Document {
  _id: Types.ObjectId;
  buyerId: Types.ObjectId;
  sellerId: Types.ObjectId;
  listingId: Types.ObjectId;
  listingSnapshot: {
    title: string;
    image: string;
    price: number;
    condition: string;
  };
  amount: number;
  status: OrderStatus;
  paymentStatus: OrderPaymentStatus;
  shippingAddress: IShippingAddress;
  timeline: IOrderTimelineEntry[];
  refundRequested: boolean;
  refundReason?: string;
  returnStage?: ReturnStage;
  returnTrackingNote?: string;
  returnShippedAt?: Date | null;
  returnReceivedAt?: Date | null;
  sellerApprovedRefundAt?: Date | null;
  refundedAt?: Date | null;
  refundTransactionId?: string;
  createdAt: Date;
  updatedAt: Date;
}

const orderSchema = new Schema<IOrder>(
  {
    buyerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    sellerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    listingId: { type: Schema.Types.ObjectId, ref: 'Listing', required: true, index: true },
    listingSnapshot: {
      title: { type: String, required: true },
      image: { type: String, default: '' },
      price: { type: Number, required: true },
      condition: { type: String, default: 'used' },
    },
    amount: { type: Number, required: true, min: 1 },
    status: {
      type: String,
      enum: ['pending', 'confirmed', 'shipped', 'delivered', 'cancelled', 'refunded'],
      default: 'pending',
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: ['unpaid', 'paid', 'failed', 'refunded'],
      default: 'unpaid',
      index: true,
    },
    shippingAddress: {
      fullName: { type: String, required: true },
      phone: { type: String, required: true },
      street: { type: String, required: true },
      area: { type: String, default: '' },
      city: { type: String, required: true },
      notes: { type: String, default: '' },
    },
    timeline: [
      {
        status: { type: String, required: true },
        note: { type: String, default: '' },
        at: { type: Date, default: Date.now },
      },
    ],
    refundRequested: { type: Boolean, default: false },
    refundReason: { type: String, default: '' },
    returnStage: {
      type: String,
      enum: ['none', 'requested', 'return_shipped', 'return_received', 'completed'],
      default: 'none',
    },
    returnTrackingNote: { type: String, default: '' },
    returnShippedAt: { type: Date, default: null },
    returnReceivedAt: { type: Date, default: null },
    sellerApprovedRefundAt: { type: Date, default: null },
    refundedAt: { type: Date, default: null },
    refundTransactionId: { type: String, default: '' },
  },
  { timestamps: true, collection: 'orders' },
);

export const OrderModel = mongoose.models.Order || mongoose.model<IOrder>('Order', orderSchema);
