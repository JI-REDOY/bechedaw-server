import mongoose, { Document, Schema, Types } from 'mongoose';

export type UserRole = 'admin' | 'user' | 'seller';
export type SellerStatus = 'pending' | 'approved' | 'rejected' | null;
export type VerificationStatus = 'unverified' | 'pending' | 'verified' | 'rejected';

export interface IUser extends Document {
  _id: Types.ObjectId;
  name: string;
  email: string;
  emailVerified: boolean;
  password?: string;
  profileImage?: string;
  phone?: string;
  address?: string;
  role: UserRole;
  sellerStatus: SellerStatus;
  businessName?: string;
  businessDescription?: string;
  isIdentityVerified: boolean;
  verificationStatus: VerificationStatus;
  verificationRejectionReason?: string;
  nidNumber?: string;
  nidDocumentUrl?: string;
  identityVerifiedAt?: Date | null;
  isBanned: boolean;
  violationCount: number;
  lastViolationAt?: Date | null;
  wishlist: Types.ObjectId[];
  following: Types.ObjectId[];
  createdAt: Date;
  updatedAt: Date;
}

const userSchema = new Schema<IUser>(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    emailVerified: { type: Boolean, default: false },
    password: { type: String, select: false },
    profileImage: { type: String, default: '' },
    phone: { type: String, default: '' },
    address: { type: String, default: '' },
    role: {
      type: String,
      enum: ['admin', 'user', 'seller'],
      default: 'user',
      index: true,
    },
    sellerStatus: {
      type: String,
      enum: ['pending', 'approved', 'rejected', null],
      default: null,
      index: true,
    },
    businessName: { type: String, default: '' },
    businessDescription: { type: String, default: '' },
    isIdentityVerified: { type: Boolean, default: false, index: true },
    verificationStatus: {
      type: String,
      enum: ['unverified', 'pending', 'verified', 'rejected'],
      default: 'unverified',
      index: true,
    },
    verificationRejectionReason: { type: String, default: '' },
    nidNumber: { type: String, default: '', select: false },
    nidDocumentUrl: { type: String, default: '', select: false },
    identityVerifiedAt: { type: Date, default: null },
    isBanned: { type: Boolean, default: false, index: true },
    violationCount: { type: Number, default: 0, min: 0 },
    lastViolationAt: { type: Date, default: null },
    wishlist: [{ type: Schema.Types.ObjectId, ref: 'Listing' }],
    following: [{ type: Schema.Types.ObjectId, ref: 'User', index: true }],
  },
  { timestamps: true, collection: 'users' },
);

export const UserModel = mongoose.models.User || mongoose.model<IUser>('User', userSchema);
