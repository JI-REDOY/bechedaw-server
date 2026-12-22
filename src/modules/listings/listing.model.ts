import mongoose, { Document, Schema, Types } from 'mongoose';

export type ListingCondition = 'new' | 'like-new' | 'used' | 'refurbished';
export type ListingStatus = 'pending' | 'approved' | 'rejected' | 'sold' | 'active';

export interface IListing extends Document {
  _id: Types.ObjectId;
  title: string;
  description: string;
  images: string[];
  price: number;
  previousPrice?: number;
  categoryId: Types.ObjectId;
  condition: ListingCondition;
  location: string;
  sellerId: Types.ObjectId;
  status: ListingStatus;
  rejectionReason?: string;
  isFeatured: boolean;
  featureRequested: boolean;
  views: number;
  reservedBy?: Types.ObjectId | null;
  reservedUntil?: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

const listingSchema = new Schema<IListing>(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, required: true, trim: true },
    images: {
      type: [String],
      validate: {
        validator: (arr: string[]) => Array.isArray(arr) && arr.length > 0,
        message: 'At least one product image is required',
      },
    },
    price: { type: Number, required: true, min: 1 },
    previousPrice: { type: Number, min: 1 },
    categoryId: { type: Schema.Types.ObjectId, ref: 'Category', required: true, index: true },
    condition: {
      type: String,
      enum: ['new', 'like-new', 'used', 'refurbished'],
      required: true,
      index: true,
    },
    location: { type: String, required: true, trim: true, index: true },
    sellerId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'sold', 'active'],
      default: 'pending',
      index: true,
    },
    rejectionReason: { type: String, default: '' },
    isFeatured: { type: Boolean, default: false, index: true },
    featureRequested: { type: Boolean, default: false },
    views: { type: Number, default: 0, min: 0 },
    reservedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reservedUntil: { type: Date, default: null },
  },
  { timestamps: true, collection: 'listings' },
);

listingSchema.index({ title: 'text', description: 'text', location: 'text' });
listingSchema.index({ status: 1, categoryId: 1, price: 1 });
listingSchema.index({ status: 1, isFeatured: 1, createdAt: -1 });

export const ListingModel =
  mongoose.models.Listing || mongoose.model<IListing>('Listing', listingSchema);
