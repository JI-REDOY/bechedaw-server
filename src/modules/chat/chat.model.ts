import mongoose, { Document, Schema, Types } from 'mongoose';

export type ConversationType = 'listing' | 'admin_seller';

export interface IConversation extends Document {
  _id: Types.ObjectId;
  type: ConversationType;
  listingId?: Types.ObjectId | null;
  sellerId?: Types.ObjectId | null;
  participants: Types.ObjectId[];
  lastMessage: string;
  lastMessageAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface IMessage extends Document {
  _id: Types.ObjectId;
  conversationId: Types.ObjectId;
  senderId: Types.ObjectId;
  text: string;
  readBy: Types.ObjectId[];
  createdAt: Date;
  updatedAt: Date;
}

const conversationSchema = new Schema<IConversation>(
  {
    type: {
      type: String,
      enum: ['listing', 'admin_seller'],
      default: 'listing',
      index: true,
    },
    listingId: {
      type: Schema.Types.ObjectId,
      ref: 'Listing',
      required: false,
      default: null,
      index: true,
    },
    sellerId: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: false,
      default: null,
      index: true,
    },
    participants: [{ type: Schema.Types.ObjectId, ref: 'User', required: true }],
    lastMessage: { type: String, default: '' },
    lastMessageAt: { type: Date, default: Date.now },
  },
  { timestamps: true, collection: 'conversations' },
);

conversationSchema.index({ participants: 1, listingId: 1 });
conversationSchema.index({ type: 1, sellerId: 1 });

const messageSchema = new Schema<IMessage>(
  {
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: 'Conversation',
      required: true,
      index: true,
    },
    senderId: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    text: { type: String, required: true, trim: true, maxlength: 2000 },
    readBy: [{ type: Schema.Types.ObjectId, ref: 'User' }],
  },
  { timestamps: true, collection: 'messages' },
);

export const ConversationModel =
  mongoose.models.Conversation || mongoose.model<IConversation>('Conversation', conversationSchema);

export const MessageModel =
  mongoose.models.Message || mongoose.model<IMessage>('Message', messageSchema);
