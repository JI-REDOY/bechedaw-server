import mongoose, { Schema, Types } from 'mongoose';

export type BrandPromoPlanKey = '1d' | '7d' | '30d';
export type BrandPromoStatus = 'pending' | 'active' | 'expired' | 'failed';

export interface IBrandPromotion {
  _id: Types.ObjectId;
  sellerId: Types.ObjectId;
  brandName: string;
  planKey: BrandPromoPlanKey;
  durationDays: 1 | 7 | 30;
  amount: number;
  status: BrandPromoStatus;
  paymentStatus: 'unpaid' | 'paid' | 'failed';
  isPaused?: boolean;
  transactionId?: string;
  stripePaymentIntentId?: string;
  startsAt?: Date | null;
  expiresAt?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const brandPromotionSchema = new Schema<IBrandPromotion>(
  {
    sellerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    brandName: {
      type: String,
      required: true,
      trim: true,
      maxlength: 60,
    },
    planKey: {
      type: String,
      enum: ['1d', '7d', '30d'],
      required: true,
    },
    durationDays: {
      type: Number,
      enum: [1, 7, 30],
      required: true,
    },
    amount: {
      type: Number,
      required: true,
      min: 1,
    },
    status: {
      type: String,
      enum: ['pending', 'active', 'expired', 'failed'],
      default: 'pending',
      index: true,
    },
    paymentStatus: {
      type: String,
      enum: ['unpaid', 'paid', 'failed'],
      default: 'unpaid',
    },
    isPaused: {
      type: Boolean,
      default: false,
      index: true,
    },
    transactionId: {
      type: String,
      unique: true,
      sparse: true,
      trim: true,
    },
    stripePaymentIntentId: {
      type: String,
      trim: true,
      index: true,
    },
    startsAt: {
      type: Date,
      default: null,
    },
    expiresAt: {
      type: Date,
      default: null,
      index: true,
    },
  },
  {
    timestamps: true,
    collection: 'brandPromotions',
  },
);

brandPromotionSchema.index({ status: 1, expiresAt: -1 });

export const BrandPromotionModel =
  mongoose.models.BrandPromotion ||
  mongoose.model<IBrandPromotion>('BrandPromotion', brandPromotionSchema);
