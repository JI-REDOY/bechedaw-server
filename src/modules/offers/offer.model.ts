import mongoose, { Document, Schema, Types } from 'mongoose';

export type OfferStatus =
  | 'pending'
  | 'countered'
  | 'accepted'
  | 'declined'
  | 'cancelled'
  | 'used';

export interface IOfferHistoryEntry {
  by: 'buyer' | 'seller';
  price: number;
  note: string;
  at: Date;
}

export interface IOffer extends Document {
  _id: Types.ObjectId;
  listingId: Types.ObjectId;
  buyerId: Types.ObjectId;
  sellerId: Types.ObjectId;
  listingPriceSnapshot: number;
  offeredPrice: number;
  counterPrice: number | null;
  agreedPrice: number | null;
  buyerNote: string;
  sellerNote: string;
  buyerCounterCount: number;
  sellerCounterCount: number;
  lastOfferedBy: 'buyer' | 'seller';
  history: IOfferHistoryEntry[];
  status: OfferStatus;
  expiresAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const offerHistorySchema = new Schema<IOfferHistoryEntry>(
  {
    by: { type: String, enum: ['buyer', 'seller'], required: true },
    price: { type: Number, required: true, min: 1 },
    note: { type: String, default: '', maxlength: 250, trim: true },
    at: { type: Date, default: Date.now },
  },
  { _id: false },
);

const offerSchema = new Schema<IOffer>(
  {
    listingId: { type: Schema.Types.ObjectId, ref: 'Listing', required: true, index: true },
    buyerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    sellerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    listingPriceSnapshot: { type: Number, required: true, min: 1 },
    offeredPrice: { type: Number, required: true, min: 1 },
    counterPrice: { type: Number, default: null },
    agreedPrice: { type: Number, default: null },
    buyerNote: { type: String, default: '', maxlength: 250, trim: true },
    sellerNote: { type: String, default: '', maxlength: 250, trim: true },
    buyerCounterCount: { type: Number, default: 0, min: 0, max: 5 },
    sellerCounterCount: { type: Number, default: 0, min: 0, max: 5 },
    lastOfferedBy: { type: String, enum: ['buyer', 'seller'], default: 'buyer' },
    history: { type: [offerHistorySchema], default: [] },
    status: {
      type: String,
      enum: ['pending', 'countered', 'accepted', 'declined', 'cancelled', 'used'],
      default: 'pending',
      index: true,
    },
    expiresAt: { type: Date, default: null },
  },
  { timestamps: true, collection: 'offers' },
);

offerSchema.index({ listingId: 1, buyerId: 1, status: 1 });

export const OfferModel = mongoose.models.Offer || mongoose.model<IOffer>('Offer', offerSchema);
