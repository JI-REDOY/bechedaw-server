import mongoose, { Document, Schema, Types } from 'mongoose';

export type PaymentMethod = 'stripe' | 'sslcommerz';
export type PaymentStatus = 'pending' | 'paid' | 'failed' | 'refunded';

export interface IPayment extends Document {
  _id: Types.ObjectId;
  orderId: Types.ObjectId;
  transactionId: string;
  amount: number;
  method: PaymentMethod;
  status: PaymentStatus;
  gatewayResponse?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

const paymentSchema = new Schema<IPayment>(
  {
    orderId: { type: Schema.Types.ObjectId, ref: 'Order', required: true, index: true },
    transactionId: { type: String, required: true, unique: true, trim: true },
    amount: { type: Number, required: true, min: 1 },
    method: { type: String, enum: ['stripe', 'sslcommerz'], required: true },
    status: {
      type: String,
      enum: ['pending', 'paid', 'failed', 'refunded'],
      default: 'pending',
      index: true,
    },
    gatewayResponse: { type: Schema.Types.Mixed, default: {} },
  },
  { timestamps: true, collection: 'payments' },
);

export const PaymentModel =
  mongoose.models.Payment || mongoose.model<IPayment>('Payment', paymentSchema);
