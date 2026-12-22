import mongoose, { Document, Schema, Types } from 'mongoose';

export type ApplicationStatus = 'pending' | 'approved' | 'rejected';

export interface ISellerApplication extends Document {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  businessName: string;
  businessDescription: string;
  nidOrDocument: string;
  status: ApplicationStatus;
  rejectionReason?: string;
  reviewedBy?: Types.ObjectId;
  reviewedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

const sellerApplicationSchema = new Schema<ISellerApplication>(
  {
    userId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    businessName: { type: String, required: true, trim: true },
    businessDescription: { type: String, required: true, trim: true },
    nidOrDocument: { type: String, default: '', trim: true },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    rejectionReason: { type: String, default: '' },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
  },
  { timestamps: true, collection: 'sellerApplications' },
);

export const SellerApplicationModel =
  mongoose.models.SellerApplication ||
  mongoose.model<ISellerApplication>('SellerApplication', sellerApplicationSchema);

/**
 * Keep the sellerApplications audit trail consistent when an admin changes a seller's
 * status directly (promote / approve / reject from Manage Users or Manage Sellers).
 */
export async function syncSellerApplicationDecision(params: {
  userId: Types.ObjectId;
  status: 'approved' | 'rejected';
  reviewedBy: Types.ObjectId;
  businessName?: string;
  businessDescription?: string;
  rejectionReason?: string;
}) {
  const now = new Date();
  const result = await SellerApplicationModel.updateMany(
    { userId: params.userId, status: 'pending' },
    {
      $set: {
        status: params.status,
        reviewedBy: params.reviewedBy,
        reviewedAt: now,
        rejectionReason: params.status === 'rejected' ? params.rejectionReason || '' : '',
      },
    },
  );

  // Record admin promotions in the audit collection even when no application existed
  if (result.matchedCount === 0 && params.status === 'approved') {
    await SellerApplicationModel.create({
      userId: params.userId,
      businessName: params.businessName?.trim() || 'Promoted by admin',
      businessDescription:
        params.businessDescription?.trim() || 'Account promoted to seller directly by an administrator.',
      nidOrDocument: '',
      status: 'approved',
      reviewedBy: params.reviewedBy,
      reviewedAt: now,
    });
  }
}
