const express = require('express');
const cors = require('cors');
const dotenv = require('dotenv');
const bodyParser = require('body-parser');
const { createClient } = require('@supabase/supabase-js');
const nodemailer = require('nodemailer');
const Razorpay = require('razorpay');
const crypto = require('crypto');

dotenv.config();

const app = express();
const PORT = process.env.PORT || 5000;

// CORS Configuration for Production
const corsOptions = {
  origin: [
    'http://localhost:3000',
    'https://niva-frontend.vercel.app',
    /\.vercel\.app$/  // Allow all Vercel preview deployments
  ],
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  credentials: true
};

// Middleware
app.use(cors(corsOptions));
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));

// Handle favicon.ico requests
app.get('/favicon.ico', (req, res) => res.status(204).end());

// Supabase Client
const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// Email Transporter
const transporter = nodemailer.createTransport({
  service: 'gmail',
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  }
});

// Razorpay Instance - LIVE MODE
console.log('Initializing Razorpay with credentials...');
console.log('Key ID:', process.env.RAZORPAY_KEY_ID);
console.log('Key Secret (masked):', process.env.RAZORPAY_KEY_SECRET ? '****' + process.env.RAZORPAY_KEY_SECRET.slice(-4) : 'NOT SET');

if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
  console.error('CRITICAL: Razorpay credentials not configured! Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in .env file');
  process.exit(1);
}

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET
});

console.log('Razorpay initialized successfully in LIVE mode');
console.log('Mode:', process.env.RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'LIVE' : 'TEST');

// Email Templates
const emailTemplates = {
  orderPlaced: {
    customer: (orderData) => ({
      subject: 'Order Placed Successfully! - Please Wait for Dispatch',
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .alert-box { background-color: #FEF3C7; border-left: 4px solid #F59E0B; padding: 15px; margin: 20px 0; border-radius: 5px; }
            .info-box { background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0; }
            .item { padding: 10px; border-bottom: 1px solid #E5E7EB; }
            .footer { text-align: center; padding: 20px; color: #6B7280; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">🎉 Order Placed Successfully!</h1>
            </div>
            <div class="content">
              <p>Dear <strong>${orderData.customer_name}</strong>,</p>
              <p>Thank you for your order! Your order has been received and is being processed.</p>
              
              <div class="alert-box">
                <p style="margin: 0; color: #92400E;"><strong>⏳ Please wait until the order is dispatched by our delivery partner.</strong></p>
                <p style="margin: 10px 0 0 0; color: #92400E;">You will receive an email notification once our partner <strong>Ravindra</strong> accepts your order.</p>
              </div>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #4F46E5;">📦 Order Details</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Total Amount:</strong> ₹${orderData.total_amount}</p>
                <p><strong>Delivery Location:</strong> ${orderData.customer_college}</p>
                <p><strong>Status:</strong> <span style="color: #F59E0B; font-weight: bold;">Order Placed - Awaiting Partner</span></p>
              </div>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #4F46E5;">🛒 Order Items</h3>
                ${orderData.items.map(item => `
                  <div class="item">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Quantity: ${item.quantity} | Price: ₹${item.price}</span>
                  </div>
                `).join('')}
              </div>
              
              <p>We appreciate your patience! 🍎🍊🍌</p>
            </div>
            <div class="footer">
              <p>Best regards,<br><strong>Fresh Fruits Delivery Team</strong></p>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `🔔 New Order Received - #${orderData.orderId}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #DC2626 0%, #991B1B 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .alert-box { background-color: #FEE2E2; border-left: 4px solid #DC2626; padding: 15px; margin: 20px 0; border-radius: 5px; }
            .info-box { background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0; }
            .customer-box { background-color: #DBEAFE; padding: 20px; border-radius: 8px; margin: 20px 0; }
            .item { padding: 10px; border-bottom: 1px solid #E5E7EB; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">⚠️ New Order Alert</h1>
            </div>
            <div class="content">
              <p>A new order has been placed and requires partner assignment.</p>
              
              <div class="alert-box">
                <p style="margin: 0; font-weight: bold; color: #991B1B;">Action Required: Assign to delivery partner Ravindra</p>
              </div>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #DC2626;">📋 Order Information</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Date:</strong> ${new Date().toLocaleString('en-IN')}</p>
                <p><strong>Total Amount:</strong> ₹${orderData.total_amount}</p>
                <p><strong>Status:</strong> Placed - Awaiting Partner</p>
              </div>
              
              <div class="customer-box">
                <h3 style="margin-top: 0; color: #1E40AF;">👤 Customer Details</h3>
                <p><strong>Name:</strong> ${orderData.customer_name}</p>
                <p><strong>Email:</strong> ${orderData.customer_email}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone || 'N/A'}</p>
                <p><strong>College:</strong> ${orderData.customer_college || 'N/A'}</p>
              </div>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #DC2626;">🛒 Order Items</h3>
                ${orderData.items.map(item => `
                  <div class="item">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''}<br>
                    <span style="color: #6B7280;">Qty: ${item.quantity} | Price: ₹${item.price} | Subtotal: ₹${item.price * item.quantity}</span>
                  </div>
                `).join('')}
                <p style="margin-top: 15px;"><strong>Total: ₹${orderData.total_amount}</strong></p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    partner: (orderData) => ({
      subject: `🚚 New Delivery Available - #${orderData.orderId}`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #059669 0%, #047857 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .alert-box { background-color: #D1FAE5; border-left: 4px solid #059669; padding: 15px; margin: 20px 0; border-radius: 5px; }
            .info-box { background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0; }
            .item { padding: 10px; border-bottom: 1px solid #E5E7EB; }
            .cta-button { background: #059669; color: white; padding: 15px 30px; text-decoration: none; border-radius: 8px; display: inline-block; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">🚚 New Delivery Order Available!</h1>
            </div>
            <div class="content">
              <p>Hello <strong>Ravindra</strong>,</p>
              <p>A new order is ready for delivery. Login to your partner dashboard to accept this order.</p>
              
              <div class="alert-box">
                <p style="margin: 0; font-weight: bold; color: #065F46;">First to accept gets the order!</p>
              </div>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #059669;">📦 Order Summary</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Delivery Location:</strong> ${orderData.customer_college}</p>
                <p><strong>Amount:</strong> ₹${orderData.total_amount}</p>
              </div>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #059669;">🛒 Items to Deliver</h3>
                ${orderData.items.map(item => `
                  <div class="item">
                    <strong>${item.name}</strong> ${item.type ? `(${item.type})` : ''} - Qty: ${item.quantity}
                  </div>
                `).join('')}
              </div>
              
              <p style="text-align: center;">
                <a href="http://localhost:3000/partner/login" class="cta-button">Login to Accept Order</a>
              </p>
            </div>
          </div>
        </body>
        </html>
      `
    })
  },
  
  orderTaken: {
    customer: (orderData) => ({
      subject: 'Your Order Has Been Accepted by Ravindra!',
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #2563EB 0%, #1E40AF 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .info-box { background-color: #EEF2FF; padding: 20px; border-radius: 8px; margin: 20px 0; }
            .partner-box { background-color: #DBEAFE; padding: 20px; border-radius: 8px; margin: 20px 0; border: 2px solid #2563EB; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">✅ Order Accepted for Delivery!</h1>
            </div>
            <div class="content">
              <p>Dear <strong>${orderData.customer_name}</strong>,</p>
              <p>Great news! Your order has been accepted by our delivery partner <strong>Ravindra</strong> and will be delivered soon.</p>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #2563EB;">📦 Order Details</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Total Amount:</strong> ₹${orderData.total_amount}</p>
                <p><strong>Status:</strong> <span style="color: #2563EB; font-weight: bold;">Accepted by Partner</span></p>
              </div>
              
              <div class="partner-box">
                <h3 style="margin-top: 0; color: #1E40AF;">🚚 Delivery Partner</h3>
                <p><strong>Name:</strong> Ravindra</p>
                <p><strong>Phone:</strong> ${orderData.partner_phone}</p>
                <p style="color: #1E3A8A; margin-top: 15px;">Your order will be out for delivery shortly. Please keep your phone handy.</p>
              </div>
              
              <p>Thank you for choosing us! 🍎🍊🍌</p>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `Order #${orderData.orderId} Accepted by Ravindra`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #2563EB 0%, #1E40AF 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .info-box { background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">✅ Order Accepted</h1>
            </div>
            <div class="content">
              <p>Partner <strong>Ravindra</strong> has accepted the order.</p>
              
              <div class="info-box">
                <h3 style="margin-top: 0;">Order Information</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone}</p>
                <p><strong>Amount:</strong> ₹${orderData.total_amount}</p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    partner: (orderData) => ({
      subject: `Order #${orderData.orderId} Confirmed - Ready for Delivery`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #2563EB 0%, #1E40AF 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .info-box { background-color: #DBEAFE; padding: 20px; border-radius: 8px; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">✅ Order Accepted Successfully</h1>
            </div>
            <div class="content">
              <p>Hello <strong>Ravindra</strong>,</p>
              <p>You have successfully accepted this order. Please prepare for delivery.</p>
              
              <div class="info-box">
                <h3 style="margin-top: 0;">Delivery Details</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Location:</strong> ${orderData.customer_college}</p>
                <p><strong>Customer Phone:</strong> ${orderData.customer_phone}</p>
                <p><strong>Amount to Collect:</strong> ₹${orderData.total_amount}</p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    })
  },
  
  orderOutForDelivery: {
    customer: (orderData) => ({
      subject: 'Your Order is Out for Delivery! 🚚',
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #9333EA 0%, #7C3AED 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .info-box { background-color: #FAF5FF; padding: 20px; border-radius: 8px; margin: 20px 0; border: 2px solid #9333EA; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">🚚 Out for Delivery!</h1>
            </div>
            <div class="content">
              <p>Dear <strong>${orderData.customer_name}</strong>,</p>
              <p>Your order is now out for delivery with <strong>Ravindra</strong> and will reach you shortly!</p>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #9333EA;">📦 Order Status</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Status:</strong> <span style="color: #9333EA; font-weight: bold;">Out for Delivery</span></p>
                <p style="margin-top: 15px;"><strong>📍 Please be available to receive your order.</strong></p>
                <p><strong>Delivery Partner:</strong> Ravindra</p>
                <p><strong>Contact:</strong> ${orderData.partner_phone}</p>
              </div>
              
              <p>Thank you for your patience! 🍎🍊🍌</p>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `Order #${orderData.orderId} Out for Delivery`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #9333EA 0%, #7C3AED 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .info-box { background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">🚚 Order Out for Delivery</h1>
            </div>
            <div class="content">
              <p>Order #${orderData.orderId} is now out for delivery by <strong>Ravindra</strong>.</p>
              
              <div class="info-box">
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone}</p>
                <p><strong>Partner:</strong> Ravindra</p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    partner: (orderData) => ({
      subject: `Order #${orderData.orderId} - Out for Delivery`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #9333EA 0%, #7C3AED 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .info-box { background-color: #FAF5FF; padding: 20px; border-radius: 8px; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">🚚 Delivery in Progress</h1>
            </div>
            <div class="content">
              <p>Hello <strong>Ravindra</strong>,</p>
              <p>Order marked as out for delivery. Safe travels!</p>
              
              <div class="info-box">
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Location:</strong> ${orderData.customer_college}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone}</p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    })
  },
  
  orderDelivered: {
    customer: (orderData) => ({
      subject: 'Order Delivered Successfully! ✅',
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #10B981 0%, #059669 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .info-box { background-color: #D1FAE5; padding: 20px; border-radius: 8px; margin: 20px 0; border: 2px solid #10B981; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">✅ Order Delivered!</h1>
            </div>
            <div class="content">
              <p>Dear <strong>${orderData.customer_name}</strong>,</p>
              <p>Your order has been delivered successfully by <strong>Ravindra</strong>! We hope you enjoy your fresh fruits.</p>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #10B981;">📦 Order Summary</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Total Amount:</strong> ₹${orderData.total_amount}</p>
                <p><strong>Status:</strong> <span style="color: #10B981; font-weight: bold;">✓ Delivered</span></p>
                <p><strong>Delivered At:</strong> ${new Date().toLocaleString('en-IN')}</p>
              </div>
              
              <p style="text-align: center; font-size: 18px;">Thank you for your order!</p>
              <p style="text-align: center;">We appreciate your business and hope to serve you again soon.</p>
              <p style="text-align: center;">Stay healthy! 🍎🍊🍌🍇🍓</p>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    admin: (orderData) => ({
      subject: `Order #${orderData.orderId} Delivered Successfully`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #10B981 0%, #059669 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .info-box { background-color: #F3F4F6; padding: 20px; border-radius: 8px; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">✅ Order Delivered</h1>
            </div>
            <div class="content">
              <p>Order #${orderData.orderId} has been delivered successfully by <strong>Ravindra</strong>.</p>
              
              <div class="info-box">
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Phone:</strong> ${orderData.customer_phone}</p>
                <p><strong>Amount:</strong> ₹${orderData.total_amount}</p>
                <p><strong>Partner:</strong> Ravindra</p>
                <p><strong>Delivered At:</strong> ${new Date().toLocaleString('en-IN')}</p>
              </div>
            </div>
          </div>
        </body>
        </html>
      `
    }),
    partner: (orderData) => ({
      subject: `Order #${orderData.orderId} - Delivery Completed`,
      html: `
        <!DOCTYPE html>
        <html>
        <head>
          <style>
            body { font-family: Arial, sans-serif; line-height: 1.6; color: #333; }
            .container { max-width: 600px; margin: 0 auto; padding: 20px; }
            .header { background: linear-gradient(135deg, #10B981 0%, #059669 100%); color: white; padding: 30px; text-align: center; border-radius: 10px 10px 0 0; }
            .content { background: #ffffff; padding: 30px; border: 1px solid #e5e7eb; }
            .info-box { background-color: #D1FAE5; padding: 20px; border-radius: 8px; margin: 20px 0; }
          </style>
        </head>
        <body>
          <div class="container">
            <div class="header">
              <h1 style="margin: 0;">✅ Delivery Completed!</h1>
            </div>
            <div class="content">
              <p>Hello <strong>Ravindra</strong>,</p>
              <p>Great job! You have successfully completed the delivery.</p>
              
              <div class="info-box">
                <h3 style="margin-top: 0; color: #059669;">📦 Delivery Summary</h3>
                <p><strong>Order ID:</strong> #${orderData.orderId}</p>
                <p><strong>Customer:</strong> ${orderData.customer_name}</p>
                <p><strong>Amount Collected:</strong> ₹${orderData.total_amount}</p>
                <p><strong>Completed At:</strong> ${new Date().toLocaleString('en-IN')}</p>
              </div>
              
              <p style="text-align: center; font-size: 18px;">Thank you for your excellent service!</p>
            </div>
          </div>
        </body>
        </html>
      `
    })
  }
};

// Helper function to send emails to all stakeholders
async function sendEmailsToAll(templateType, orderData) {
  const adminEmail = process.env.ADMIN_EMAIL || process.env.EMAIL_USER;
  const partnerEmail = process.env.PARTNER_EMAIL;
  
  const templates = emailTemplates[templateType];
  
  try {
    // Send to customer
    if (orderData.customer_email) {
      const customerEmail = templates.customer(orderData);
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: orderData.customer_email,
        subject: customerEmail.subject,
        html: customerEmail.html
      });
      console.log(`✅ Customer email sent for ${templateType}`);
    }
    
    // Send to admin
    const adminEmailTemplate = templates.admin(orderData);
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: adminEmail,
      subject: adminEmailTemplate.subject,
      html: adminEmailTemplate.html
    });
    console.log(`✅ Admin email sent for ${templateType}`);
    
    // Send to partner
    if (partnerEmail) {
      const partnerEmailTemplate = templates.partner(orderData);
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: partnerEmail,
        subject: partnerEmailTemplate.subject,
        html: partnerEmailTemplate.html
      });
      console.log(`✅ Partner email sent for ${templateType}`);
    }
  } catch (error) {
    console.error(`❌ Error sending emails for ${templateType}:`, error.message);
  }
}

// Routes

// Create or update customer record (bypasses RLS using service key)
app.post('/api/customers/upsert', async (req, res) => {
  try {
    const { id, name, email, phone, college } = req.body;
    
    if (!id || !email) {
      return res.status(400).json({ success: false, message: 'Missing required fields: id and email' });
    }
    
    // First check if a record exists with this ID or email
    const { data: existing } = await supabase
      .from('customers')
      .select('*')
      .or(`id.eq.${id},email.eq.${email}`)
      .maybeSingle();
    
    let data, error;
    
    if (existing) {
      // Update existing record - preserve phone and college if not provided or empty
      const updateData = {
        name: name || existing.name || email.split('@')[0],
        email
      };
      
      // Only update phone if a non-empty value is provided
      if (phone && phone.trim() !== '') {
        updateData.phone = phone;
      }
      
      // Only update college if a non-empty value is provided
      if (college && college.trim() !== '') {
        updateData.college = college;
      }
      
      const updateResult = await supabase
        .from('customers')
        .update(updateData)
        .eq('id', existing.id)
        .select()
        .single();
      
      data = updateResult.data;
      error = updateResult.error;
    } else {
      // Insert new record
      const insertResult = await supabase
        .from('customers')
        .insert([
          { 
            id,
            name: name || email.split('@')[0],
            email,
            phone: phone || '',
            college: college || ''
          }
        ])
        .select()
        .single();
      
      data = insertResult.data;
      error = insertResult.error;
    }
    
    if (error) {
      console.error('Error upserting customer:', error);
      return res.status(500).json({ success: false, message: error.message });
    }
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in customer upsert:', error);
    res.status(500).json({ success: false, message: 'Failed to create/update customer record' });
  }
});

// Update customer profile (bypasses RLS using service key)
app.put('/api/customers/update/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, college } = req.body;
    
    if (!id) {
      return res.status(400).json({ success: false, message: 'Missing customer ID' });
    }
    
    const updateData = {};
    if (name !== undefined) updateData.name = name;
    if (phone !== undefined) updateData.phone = phone;
    if (college !== undefined) updateData.college = college;
    
    const { data, error } = await supabase
      .from('customers')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();
    
    if (error) {
      console.error('Error updating customer:', error);
      return res.status(500).json({ success: false, message: error.message });
    }
    
    if (!data) {
      return res.status(404).json({ success: false, message: 'Customer not found' });
    }
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in customer update:', error);
    res.status(500).json({ success: false, message: 'Failed to update customer record' });
  }
});

// Get customer by ID (bypasses RLS using service key)
app.get('/api/customers/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    if (!id) {
      return res.status(400).json({ success: false, message: 'Missing customer ID' });
    }
    
    const { data, error } = await supabase
      .from('customers')
      .select('*')
      .eq('id', id)
      .maybeSingle();
    
    if (error) {
      console.error('Error fetching customer:', error);
      return res.status(500).json({ success: false, message: error.message });
    }
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error in customer fetch:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch customer record' });
  }
});

// Admin OTP Login via Email
app.post('/api/admin/send-otp', async (req, res) => {
  try {
    const { email } = req.body;
    
    // Verify admin email
    const adminEmail = process.env.ADMIN_EMAIL;
    if (email !== adminEmail) {
      return res.status(403).json({ success: false, message: 'Unauthorized email address' });
    }
    
    // Generate 6-digit OTP
    const otp = Math.floor(100000 + Math.random() * 900000);
    
    // Store OTP in database with expiry (5 minutes)
    const { data, error } = await supabase
      .from('admin_otp')
      .insert([
        { 
          email: email, 
          otp: otp,
          expires_at: new Date(Date.now() + 5 * 60000).toISOString()
        }
      ]);
    
    if (error) throw error;
    
    // Send OTP via Email
    await transporter.sendMail({
      from: process.env.EMAIL_USER,
      to: email,
      subject: 'Admin Login OTP - Fruit Bowl Delivery',
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f4f4f4;">
          <div style="background-color: white; padding: 30px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
            <h2 style="color: #7c3aed; text-align: center; margin-bottom: 20px;">Admin Login OTP</h2>
            <p style="color: #333; font-size: 16px;">Your One-Time Password for admin login is:</p>
            <div style="background: linear-gradient(135deg, #667eea 0%, #764ba2 100%); color: white; font-size: 36px; font-weight: bold; text-align: center; padding: 20px; border-radius: 8px; letter-spacing: 8px; margin: 30px 0;">
              ${otp}
            </div>
            <p style="color: #666; font-size: 14px; margin-top: 20px;">⏱️ This OTP is valid for <strong>5 minutes</strong> only.</p>
            <p style="color: #666; font-size: 14px;">🔒 If you didn't request this OTP, please ignore this email.</p>
            <hr style="border: none; border-top: 1px solid #eee; margin: 30px 0;">
            <p style="color: #999; font-size: 12px; text-align: center;">Fruit Bowl Delivery Admin System</p>
          </div>
        </div>
      `
    });
    
    console.log(`OTP sent to ${email}: ${otp}`);
    
    res.json({ success: true, message: 'OTP sent successfully to your email. Please check your inbox.' });
  } catch (error) {
    console.error('Error sending OTP:', error);
    res.status(500).json({ success: false, message: 'Failed to send OTP. Please try again.' });
  }
});

app.post('/api/admin/verify-otp', async (req, res) => {
  try {
    const { email, otp } = req.body;
    
    const { data, error } = await supabase
      .from('admin_otp')
      .select('*')
      .eq('email', email)
      .eq('otp', otp)
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(1)
      .single();
    
    if (error || !data) {
      return res.status(401).json({ success: false, message: 'Invalid or expired OTP' });
    }
    
    // Delete used OTP
    await supabase.from('admin_otp').delete().eq('id', data.id);
    
    res.json({ success: true, message: 'Login successful', role: 'admin' });
  } catch (error) {
    console.error('Error verifying OTP:', error);
    res.status(500).json({ success: false, message: 'Verification failed' });
  }
});

// Partner Login (Database check)
app.post('/api/partner/login', async (req, res) => {
  try {
    const { phone, password } = req.body;
    
    if (!phone || !password) {
      return res.status(400).json({ success: false, message: 'Phone and password required' });
    }
    
    const { data: partner, error } = await supabase
      .from('partners')
      .select('*')
      .eq('phone', phone)
      .eq('password', password)
      .maybeSingle();
    
    if (error) {
      console.error('Error checking partner credentials:', error);
      return res.status(500).json({ success: false, message: 'Login failed' });
    }
    
    if (partner) {
      res.json({ success: true, message: 'Login successful', role: 'partner', partner });
    } else {
      res.status(401).json({ success: false, message: 'Invalid credentials' });
    }
  } catch (error) {
    console.error('Error in partner login:', error);
    res.status(500).json({ success: false, message: 'Login failed' });
  }
});

// Get all partners (Admin)
app.get('/api/admin/partners', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('partners')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, partners: data });
  } catch (error) {
    console.error('Error fetching partners:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch partners' });
  }
});

// Create partner (Admin)
app.post('/api/admin/partners', async (req, res) => {
  try {
    const { name, phone, password } = req.body;
    
    if (!name || !phone || !password) {
      return res.status(400).json({ success: false, message: 'Name, phone and password required' });
    }
    
    // Check if phone already exists
    const { data: existing } = await supabase
      .from('partners')
      .select('phone')
      .eq('phone', phone)
      .maybeSingle();
    
    if (existing) {
      return res.status(400).json({ success: false, message: 'Partner with this phone already exists' });
    }
    
    const { data, error } = await supabase
      .from('partners')
      .insert([{ name, phone, password }])
      .select()
      .single();
    
    if (error) throw error;
    
    res.json({ success: true, partner: data });
  } catch (error) {
    console.error('Error creating partner:', error);
    res.status(500).json({ success: false, message: 'Failed to create partner' });
  }
});

// Update partner (Admin)
app.put('/api/admin/partners/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { name, phone, password } = req.body;
    
    const updateData = {};
    if (name) updateData.name = name;
    if (phone) updateData.phone = phone;
    if (password) updateData.password = password;
    
    const { data, error } = await supabase
      .from('partners')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();
    
    if (error) throw error;
    
    res.json({ success: true, partner: data });
  } catch (error) {
    console.error('Error updating partner:', error);
    res.status(500).json({ success: false, message: 'Failed to update partner' });
  }
});

// Delete partner (Admin)
app.delete('/api/admin/partners/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase
      .from('partners')
      .delete()
      .eq('id', id);
    
    if (error) throw error;
    
    res.json({ success: true, message: 'Partner deleted successfully' });
  } catch (error) {
    console.error('Error deleting partner:', error);
    res.status(500).json({ success: false, message: 'Failed to delete partner' });
  }
});

// Get all orders (Admin)
app.get('/api/admin/orders', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('orders')
      .select(`
        *,
        customers (name, email, phone, address),
        delivery_partners (name, phone)
      `)
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, orders: data });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// Get dashboard stats (Admin)
app.get('/api/admin/stats', async (req, res) => {
  try {
    const { data: orders } = await supabase.from('orders').select('*');
    const { data: customers } = await supabase.from('customers').select('*');
    
    const totalRevenue = orders.reduce((sum, order) => sum + (order.amount || 0), 0);
    const activeSubscriptions = orders.filter(o => o.status === 'active').length;
    
    res.json({
      success: true,
      stats: {
        totalOrders: orders.length,
        totalCustomers: customers.length,
        totalRevenue,
        activeSubscriptions
      }
    });
  } catch (error) {
    console.error('Error fetching stats:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch stats' });
  }
});

// =======================
// PACKS ENDPOINTS (Admin)
// =======================

// Get all packs
app.get('/api/admin/packs', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('packs')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, packs: data });
  } catch (error) {
    console.error('Error fetching packs:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch packs' });
  }
});

// Create pack
app.post('/api/admin/packs', async (req, res) => {
  try {
    const { packName, packDescription, usesOfPack, numberOfDays, category, cost, items } = req.body;
    
    if (!packName || !packDescription || !usesOfPack || !numberOfDays || !category || !cost || !items) {
      return res.status(400).json({ success: false, message: 'All fields are required' });
    }
    
    const { data, error } = await supabase
      .from('packs')
      .insert([{
        pack_name: packName,
        pack_description: packDescription,
        uses_of_pack: usesOfPack,
        number_of_days: parseInt(numberOfDays),
        category: category,
        cost: parseFloat(cost),
        items: items
      }])
      .select()
      .single();
    
    if (error) throw error;
    
    res.json({ success: true, pack: data, message: 'Pack created successfully' });
  } catch (error) {
    console.error('Error creating pack:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to create pack' });
  }
});

// Delete pack
app.delete('/api/admin/packs/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase
      .from('packs')
      .delete()
      .eq('id', id);
    
    if (error) throw error;
    
    res.json({ success: true, message: 'Pack deleted successfully' });
  } catch (error) {
    console.error('Error deleting pack:', error);
    res.status(500).json({ success: false, message: 'Failed to delete pack' });
  }
});

// =======================
// FRUITS ENDPOINTS (Admin)
// =======================

// Get all fruits
app.get('/api/admin/fruits', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('fruits')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, fruits: data });
  } catch (error) {
    console.error('Error fetching fruits:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch fruits' });
  }
});

// Create fruit (with image upload)
app.post('/api/admin/fruits', async (req, res) => {
  try {
    const { name, description, category, price, image } = req.body;
    
    if (!name || !description || !category || !price) {
      return res.status(400).json({ success: false, message: 'Name, description, category and price are required' });
    }
    
    const { data, error } = await supabase
      .from('fruits')
      .insert([{
        name: name,
        description: description,
        category: category,
        price: parseFloat(price),
        image_url: image || null
      }])
      .select()
      .single();
    
    if (error) throw error;
    
    res.json({ success: true, fruit: data, message: 'Fruit added successfully' });
  } catch (error) {
    console.error('Error creating fruit:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to add fruit' });
  }
});

// Delete fruit
app.delete('/api/admin/fruits/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase
      .from('fruits')
      .delete()
      .eq('id', id);
    
    if (error) throw error;
    
    res.json({ success: true, message: 'Fruit deleted successfully' });
  } catch (error) {
    console.error('Error deleting fruit:', error);
    res.status(500).json({ success: false, message: 'Failed to delete fruit' });
  }
});

// =======================
// CUSTOMER ENDPOINTS
// =======================

// Get packs for customers
app.get('/api/customer/packs', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('packs')
      .select('*')
      .order('cost', { ascending: true });
    
    if (error) throw error;
    
    res.json({ success: true, packs: data });
  } catch (error) {
    console.error('Error fetching packs:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch packs' });
  }
});

// Get fruits for customers
app.get('/api/customer/fruits', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('fruits')
      .select('*')
      .order('name', { ascending: true });
    
    if (error) throw error;
    
    res.json({ success: true, fruits: data });
  } catch (error) {
    console.error('Error fetching fruits:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch fruits' });
  }
});

// Get fruits (public endpoint for search)
app.get('/api/fruits', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('fruits')
      .select('*')
      .order('name', { ascending: true });
    
    if (error) throw error;
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching fruits:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch fruits' });
  }
});

// Get packs (public endpoint for search)
app.get('/api/packs', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('packs')
      .select('*')
      .order('cost', { ascending: true });
    
    if (error) throw error;
    
    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching packs:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch packs' });
  }
});

// Create order (Customer)
app.post('/api/customer/order', async (req, res) => {
  try {
    const { customerId, subscriptionDays, amount } = req.body;
    
    const { data, error } = await supabase
      .from('orders')
      .insert([
        {
          customer_id: customerId,
          subscription_days: subscriptionDays,
          amount: amount,
          status: 'pending',
          start_date: new Date().toISOString()
        }
      ])
      .select()
      .single();
    
    if (error) throw error;
    
    // Get customer email
    const { data: customer } = await supabase
      .from('customers')
      .select('email, name')
      .eq('id', customerId)
      .single();
    
    // Send confirmation email
    if (customer && customer.email) {
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: customer.email,
        subject: 'Order Confirmation - Fruit Bowl Delivery',
        html: `
          <h2>Order Confirmed!</h2>
          <p>Hi ${customer.name},</p>
          <p>Your fruit bowl subscription order has been placed successfully.</p>
          <p><strong>Order Details:</strong></p>
          <ul>
            <li>Order ID: ${data.id}</li>
            <li>Subscription: ${subscriptionDays} days</li>
            <li>Amount: ₹${amount}</li>
          </ul>
          <p>You will receive fresh fruit bowls daily (except Sundays).</p>
          <p>Thank you for choosing our service!</p>
        `
      });
    }
    
    res.json({ success: true, order: data, message: 'Order placed successfully' });
  } catch (error) {
    console.error('Error creating order:', error);
    res.status(500).json({ success: false, message: 'Failed to create order' });
  }
});

// Get partner deliveries
app.get('/api/partner/deliveries', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    
    const { data, error } = await supabase
      .from('deliveries')
      .select(`
        *,
        orders (
          *,
          customers (name, email, phone, address)
        )
      `)
      .eq('delivery_date', today)
      .order('created_at', { ascending: false});
    
    if (error) throw error;
    
    res.json({ success: true, deliveries: data });
  } catch (error) {
    console.error('Error fetching deliveries:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch deliveries' });
  }
});

// Get partner orders (NEW)
app.get('/api/partner/orders', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .order('order_date', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, orders: data });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders' });
  }
});

// Partner takes an order
app.put('/api/partner/order/:id/take', async (req, res) => {
  try {
    const { id } = req.params;
    const { partnerId, partnerName, partnerPhone } = req.body;
    
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', id)
      .single();
    
    if (fetchError) throw fetchError;
    
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('orders')
      .update({
        status: 'taken',
        partner_id: partnerId,
        partner_name: partnerName,
        partner_phone: partnerPhone,
        taken_at: now,
        updated_at: now
      })
      .eq('id', id)
      .select()
      .single();
    
    if (error) throw error;
    
    // Send emails to customer, admin, and partner using new template system
    try {
      const orderData = {
        orderId: id.slice(0, 8).toUpperCase(),
        customer_name: order.customer_name,
        customer_email: order.customer_email,
        customer_phone: order.customer_phone,
        customer_college: order.customer_college,
        total_amount: order.total_amount,
        partner_phone: partnerPhone
      };
      
      await sendEmailsToAll('orderTaken', orderData);
      
    } catch (emailError) {
      console.error('Failed to send emails for order taken:', emailError.message);
    }
    
    res.json({ success: true, message: 'Order taken successfully', order: data });
  } catch (error) {
    console.error('Error taking order:', error);
    res.status(500).json({ success: false, message: 'Failed to take order', error: error.message });
  }
});

// Partner marks order as out for delivery
app.put('/api/partner/order/:id/out-for-delivery', async (req, res) => {
  try {
    const { id } = req.params;
    
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', id)
      .single();
    
    if (fetchError) throw fetchError;
    
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('orders')
      .update({
        status: 'out_for_delivery',
        out_for_delivery_at: now,
        updated_at: now
      })
      .eq('id', id)
      .select()
      .single();
    
    if (error) throw error;
    
    // Send emails to customer, admin, and partner using new template system
    try {
      const orderData = {
        orderId: id.slice(0, 8).toUpperCase(),
        customer_name: order.customer_name,
        customer_email: order.customer_email,
        customer_phone: order.customer_phone,
        customer_college: order.customer_college,
        total_amount: order.total_amount,
        partner_phone: order.partner_phone
      };
      
      await sendEmailsToAll('orderOutForDelivery', orderData);
      } catch (emailError) {
        console.error('Failed to send emails for out for delivery:', emailError.message);
      }
    
    res.json({ success: true, message: 'Order marked as out for delivery', order: data });
  } catch (error) {
    console.error('Error updating order:', error);
    res.status(500).json({ success: false, message: 'Failed to update order status', error: error.message });
  }
});

// Partner marks order as delivered
app.put('/api/partner/order/:id/delivered', async (req, res) => {
  try {
    const { id } = req.params;
    
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', id)
      .single();
    
    if (fetchError) throw fetchError;
    
    const now = new Date().toISOString();
    const { data, error } = await supabase
      .from('orders')
      .update({
        status: 'delivered',
        delivered_at: now,
        updated_at: now
      })
      .eq('id', id)
      .select()
      .single();
    
    if (error) throw error;
    
    // Send emails to customer, admin, and partner using new template system
    try {
      const orderData = {
        orderId: id.slice(0, 8).toUpperCase(),
        customer_name: order.customer_name,
        customer_email: order.customer_email,
        customer_phone: order.customer_phone,
        customer_college: order.customer_college,
        total_amount: order.total_amount
      };
      
      await sendEmailsToAll('orderDelivered', orderData);
    } catch (emailError) {
      console.error('Failed to send emails for delivered order:', emailError.message);
    }
    
    res.json({ success: true, message: 'Order delivered successfully', order: data });
  } catch (error) {
    console.error('Error delivering order:', error);
    res.status(500).json({ success: false, message: 'Failed to mark order as delivered', error: error.message });
  }
});

// Update delivery status
app.put('/api/partner/delivery/:id/status', async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;
    
    const { data, error } = await supabase
      .from('deliveries')
      .update({ status, updated_at: new Date().toISOString() })
      .eq('id', id)
      .select(`
        *,
        orders (
          customers (email, name)
        )
      `)
      .single();
    
    if (error) throw error;
    
    // Send email notification to customer
    const customer = data.orders?.customers;
    if (customer && customer.email && status === 'delivered') {
      await transporter.sendMail({
        from: process.env.EMAIL_USER,
        to: customer.email,
        subject: 'Your Fruit Bowl Has Been Delivered!',
        html: `
          <h2>Delivery Completed</h2>
          <p>Hi ${customer.name},</p>
          <p>Your fruit bowl has been delivered successfully!</p>
          <p>Enjoy your fresh fruits. 🍎🍊🍌🍇🍓</p>
          <p>See you tomorrow!</p>
        `
      });
    }
    
    res.json({ success: true, delivery: data });
  } catch (error) {
    console.error('Error updating delivery:', error);
    res.status(500).json({ success: false, message: 'Failed to update delivery' });
  }
});

// Get daily menu
app.get('/api/menu/today', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    
    const { data, error } = await supabase
      .from('daily_menu')
      .select('*')
      .eq('date', today)
      .single();
    
    if (error && error.code !== 'PGRST116') throw error;
    
    res.json({ success: true, menu: data || null });
  } catch (error) {
    console.error('Error fetching menu:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch menu' });
  }
});

// Razorpay Routes

// Test Razorpay connection
app.get('/api/payment/test', async (req, res) => {
  try {
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({
        success: false,
        error: 'Razorpay credentials not configured'
      });
    }
    
    const mode = process.env.RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'LIVE' : 'TEST';
    
    res.json({
      success: true,
      message: 'Razorpay is configured',
      mode: mode,
      keyId: process.env.RAZORPAY_KEY_ID,
      keySecretSet: !!process.env.RAZORPAY_KEY_SECRET
    });
  } catch (error) {
    console.error('Payment test error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Create Razorpay order
app.post('/api/payment/create-order', async (req, res) => {
  try {
    const { amount, currency = 'INR', receipt } = req.body;
    
    console.log('====== RAZORPAY ORDER CREATION ======');
    console.log('Received payment request:', { amount, currency, receipt });
    console.log('Razorpay Mode:', process.env.RAZORPAY_KEY_ID.startsWith('rzp_live_') ? 'LIVE' : 'TEST');
    console.log('Key ID:', process.env.RAZORPAY_KEY_ID);
    
    if (!amount || amount <= 0) {
      console.error('ERROR: Invalid amount:', amount);
      return res.status(400).json({ success: false, message: 'Invalid amount' });
    }
    
    const options = {
      amount: Math.round(amount * 100), // amount in smallest currency unit (paise)
      currency,
      receipt: receipt || `receipt_${Date.now()}`,
      payment_capture: 1 // auto capture
    };
    
    console.log('Creating Razorpay order with options:', options);
    
    const order = await razorpay.orders.create(options);
    
    console.log('SUCCESS: Razorpay order created:', order.id);
    console.log('Order Amount:', order.amount, 'Currency:', order.currency);
    console.log('======================================');
    
    res.json({
      success: true,
      order: {
        id: order.id,
        amount: order.amount,
        currency: order.currency,
        receipt: order.receipt
      }
    });
  } catch (error) {
    console.error('====== RAZORPAY ORDER CREATION FAILED ======');
    console.error('Error creating Razorpay order:', error);
    console.error('Error details:', error.error || error.message);
    console.error('Status Code:', error.statusCode);
    console.error('===========================================');
    res.status(500).json({ 
      success: false, 
      message: 'Failed to create order', 
      error: error.message,
      details: error.error ? error.error.description : 'Unknown error'
    });
  }
});

// Verify Razorpay payment signature
app.post('/api/payment/verify', async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    
    console.log('====== PAYMENT VERIFICATION ======');
    console.log('Order ID:', razorpay_order_id);
    console.log('Payment ID:', razorpay_payment_id);
    
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      console.error('❌ Missing payment verification details');
      return res.status(400).json({ 
        success: false, 
        message: 'Missing payment details. All fields are required.' 
      });
    }
    
    if (!process.env.RAZORPAY_KEY_SECRET) {
      console.error('❌ CRITICAL: RAZORPAY_KEY_SECRET not configured');
      return res.status(500).json({ 
        success: false, 
        message: 'Payment verification not configured' 
      });
    }
    
    // Generate signature for verification using HMAC SHA256
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    const body = razorpay_order_id + '|' + razorpay_payment_id;
    const generatedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(body)
      .digest('hex');
    
    console.log('Signature verification:', {
      generated: generatedSignature.substring(0, 10) + '...',
      received: razorpay_signature.substring(0, 10) + '...',
      match: generatedSignature === razorpay_signature
    });
    
    if (generatedSignature !== razorpay_signature) {
      console.error('❌ Invalid payment signature - potential fraud attempt');
      return res.status(400).json({ 
        success: false, 
        message: 'Invalid payment signature. Payment verification failed.' 
      });
    }
    
    // Signature is valid - now fetch payment details from Razorpay
    try {
      const payment = await razorpay.payments.fetch(razorpay_payment_id);
      
      console.log('Payment details fetched:', {
        status: payment.status,
        amount: payment.amount,
        currency: payment.currency,
        method: payment.method
      });
      
      // Check payment status
      if (payment.status === 'captured' || payment.status === 'authorized') {
        console.log('✅ Payment verified successfully');
        console.log('=====================================');
        
        return res.json({
          success: true,
          message: 'Payment verified successfully',
          payment: {
            id: razorpay_payment_id,
            order_id: razorpay_order_id,
            amount: payment.amount / 100, // Convert from paise to rupees
            currency: payment.currency,
            status: payment.status,
            method: payment.method
          }
        });
      }
      
      // Handle failed payments
      if (payment.status === 'failed') {
        console.error('❌ Payment failed at gateway');
        return res.status(400).json({
          success: false,
          message: 'Payment failed at gateway',
          status: payment.status
        });
      }
      
      // Handle pending payments
      if (payment.status === 'pending') {
        console.warn('⏳ Payment is pending confirmation');
        return res.status(202).json({
          success: false,
          message: 'Payment is pending confirmation. Please wait.',
          status: payment.status
        });
      }
      
      // Unknown status
      console.error('❌ Unexpected payment status:', payment.status);
      return res.status(400).json({ 
        success: false, 
        message: `Unexpected payment status: ${payment.status}`,
        status: payment.status
      });
      
    } catch (fetchError) {
      console.error('❌ Error fetching payment details:', fetchError);
      
      // Check for "order already paid" error
      if (fetchError.message && fetchError.message.includes('already been paid')) {
        console.error('❌ ORDER ALREADY PAID - Duplicate payment attempt');
        return res.status(409).json({
          success: false,
          message: 'This order has already been paid. Please create a new order.',
          error_code: 'ORDER_ALREADY_PAID'
        });
      }
      
      // If signature was valid but we can't fetch details, still consider it verified
      // This handles network issues with Razorpay API
      console.warn('⚠️ Signature valid but payment fetch failed - accepting as verified');
      return res.json({
        success: true,
        message: 'Payment verified successfully (signature valid)',
        payment: {
          id: razorpay_payment_id,
          order_id: razorpay_order_id
        }
      });
    }
    
  } catch (error) {
    console.error('❌ Error verifying payment:', error);
    console.error('=====================================');
    res.status(500).json({ 
      success: false, 
      message: 'Failed to verify payment', 
      error: error.message 
    });
  }
});

// Get Razorpay payment details
app.get('/api/payment/:paymentId', async (req, res) => {
  try {
    const { paymentId } = req.params;
    const payment = await razorpay.payments.fetch(paymentId);
    
    res.json({ success: true, payment });
  } catch (error) {
    console.error('Error fetching payment:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch payment details', error: error.message });
  }
});

// Razorpay Webhook Handler - For payment notifications in LIVE mode
app.post('/api/payment/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    
    if (!webhookSecret) {
      console.error('CRITICAL: RAZORPAY_WEBHOOK_SECRET not configured');
      return res.status(500).json({ error: 'Webhook not configured' });
    }
    
    // Get signature from headers
    const receivedSignature = req.headers['x-razorpay-signature'];
    
    if (!receivedSignature) {
      console.error('Webhook: Missing signature');
      return res.status(400).json({ error: 'Missing signature' });
    }
    
    // Verify webhook signature
    const body = JSON.stringify(req.body);
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(body)
      .digest('hex');
    
    if (receivedSignature !== expectedSignature) {
      console.error('Webhook: Invalid signature - potential fraud');
      return res.status(400).json({ error: 'Invalid signature' });
    }
    
    // Process webhook event
    const event = req.body.event;
    const payload = req.body.payload;
    
    console.log('Webhook received:', event);
    
    switch (event) {
      case 'payment.captured':
        console.log('Payment captured:', payload.payment.entity.id);
        // Update order status in database if needed
        break;
        
      case 'payment.failed':
        console.log('Payment failed:', payload.payment.entity.id);
        // Handle failed payment - send notification, update status
        break;
        
      case 'order.paid':
        console.log('Order paid:', payload.order.entity.id);
        // Order fully paid
        break;
        
      default:
        console.log('Unhandled webhook event:', event);
    }
    
    // Always respond with 200 to acknowledge receipt
    res.json({ status: 'ok' });
  } catch (error) {
    console.error('Webhook processing error:', error);
    res.status(500).json({ error: 'Webhook processing failed' });
  }
});

// Create Order
app.post('/api/orders', async (req, res) => {
  try {
    const { 
      customer_id, 
      customer_name, 
      customer_email, 
      customer_phone, 
      customer_college, 
      items, 
      total_amount, 
      status, 
      order_date,
      payment_id,
      payment_method,
      is_subscription,
      subscription_start_date,
      subscription_end_date
    } = req.body;
    
    console.log('Order creation request received:', {
      customer_id,
      customer_name,
      customer_email,
      items_type: typeof items,
      items_length: Array.isArray(items) ? items.length : 'not an array',
      total_amount,
      status,
      payment_id,
      payment_method,
      is_subscription
    });
    
    if (!customer_id || !items || !total_amount) {
      return res.status(400).json({ success: false, message: 'Missing required fields' });
    }

    // Ensure items is properly formatted (handle both array and string)
    const itemsData = typeof items === 'string' ? items : JSON.stringify(items);

    // Generate delivery dates if subscription (excluding Sundays)
    let delivery_dates = [];
    if (is_subscription && subscription_start_date && subscription_end_date) {
      const startDate = new Date(subscription_start_date);
      const endDate = new Date(subscription_end_date);
      let currentDate = new Date(startDate);
      
      while (currentDate <= endDate) {
        // Skip Sundays (0 = Sunday)
        if (currentDate.getDay() !== 0) {
          delivery_dates.push({
            date: currentDate.toISOString().split('T')[0],
            status: 'pending', // pending, delivered
            delivered_at: null
          });
        }
        currentDate.setDate(currentDate.getDate() + 1);
      }
    }

    // Insert order into database
    const { data, error } = await supabase
      .from('orders')
      .insert([{
        customer_id,
        customer_name,
        customer_email,
        customer_phone,
        customer_college,
        items: itemsData,
        total_amount,
        status: status || 'placed',
        order_date: order_date || new Date().toISOString(),
        placed_at: new Date().toISOString(),
        payment_id: payment_id || null,
        payment_method: payment_method || null,
        is_subscription: is_subscription || false,
        subscription_start_date: subscription_start_date || null,
        subscription_end_date: subscription_end_date || null,
        delivery_dates: JSON.stringify(delivery_dates)
      }])
      .select()
      .single();

    if (error) {
      console.error('Error creating order:', error);
      console.error('Error details:', JSON.stringify(error, null, 2));
      return res.status(500).json({ success: false, message: 'Failed to create order', error: error.message });
    }
    
    console.log('Order created successfully in database:', { 
      orderId: data?.id, 
      status: data?.status,
      is_subscription: data?.is_subscription 
    });

    // Send emails to customer, admin, and partner using new template system (non-blocking)
    const orderData = {
      orderId: data.id.slice(0, 8).toUpperCase(),
      customer_name,
      customer_email,
      customer_phone,
      customer_college,
      total_amount,
      items: Array.isArray(items) ? items : JSON.parse(items),
      partner_phone: 'Contact Soon'
    };
    
    // Send emails in background without waiting
    sendEmailsToAll('orderPlaced', orderData).catch(emailError => {
      console.error('Email sending failed:', emailError.message);
    });

    res.json({ success: true, order: data });
  } catch (error) {
    console.error('Error creating order:', error);
    res.status(500).json({ success: false, message: 'Failed to create order', error: error.message });
  }
});

// Get All Orders (for admin/partner)
app.get('/api/orders', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching orders:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
    }

    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
  }
});

// Get Orders by Customer ID
app.get('/api/orders/customer/:customerId', async (req, res) => {
  try {
    const { customerId } = req.params;

    const { data, error } = await supabase
      .from('orders')
      .select('*')
      .eq('customer_id', customerId)
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching customer orders:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
    }

    res.json({ success: true, data });
  } catch (error) {
    console.error('Error fetching customer orders:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch orders', error: error.message });
  }
});

// Delete Order by ID
app.delete('/api/orders/:id', async (req, res) => {
  try {
    const { id } = req.params;

    const { data, error } = await supabase
      .from('orders')
      .delete()
      .eq('id', id)
      .select();

    if (error) {
      console.error('Error deleting order:', error);
      return res.status(500).json({ success: false, message: 'Failed to delete order', error: error.message });
    }

    if (!data || data.length === 0) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    res.json({ success: true, message: 'Order deleted successfully', data: data[0] });
  } catch (error) {
    console.error('Error deleting order:', error);
    res.status(500).json({ success: false, message: 'Failed to delete order', error: error.message });
  }
});

// Subscription Settings Storage (in-memory for now, can be moved to database later)
let subscriptionSettings = {
  isOpen: true,
  nextAvailableDate: null
};

// Get subscription settings
app.get('/api/subscription-settings', (req, res) => {
  try {
    res.json({ success: true, data: subscriptionSettings });
  } catch (error) {
    console.error('Error fetching subscription settings:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscription settings' });
  }
});

// Update subscription settings (Admin only)
app.post('/api/subscription-settings', (req, res) => {
  try {
    const { isOpen } = req.body;
    
    subscriptionSettings.isOpen = isOpen;
    
    // If closing, set next available date to 1st of next month
    if (!isOpen) {
      const now = new Date();
      const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
      subscriptionSettings.nextAvailableDate = nextMonth.toISOString();
    } else {
      subscriptionSettings.nextAvailableDate = null;
    }
    
    console.log('Subscription settings updated:', subscriptionSettings);
    res.json({ success: true, data: subscriptionSettings });
  } catch (error) {
    console.error('Error updating subscription settings:', error);
    res.status(500).json({ success: false, message: 'Failed to update subscription settings' });
  }
});

// Subscription configuration storage
let subscriptionConfig = {
  month: '',
  totalDays: 0
};

// Get subscription configuration
app.get('/api/subscription-config', (req, res) => {
  try {
    res.json({ success: true, data: subscriptionConfig });
  } catch (error) {
    console.error('Error fetching subscription config:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscription config' });
  }
});

// Save subscription configuration
app.post('/api/subscription-config', (req, res) => {
  try {
    const { month, totalDays } = req.body;
    
    subscriptionConfig = {
      month: month || '',
      totalDays: parseInt(totalDays) || 0
    };
    
    console.log('Subscription config updated:', subscriptionConfig);
    res.json({ success: true, data: subscriptionConfig });
  } catch (error) {
    console.error('Error saving subscription config:', error);
    res.status(500).json({ success: false, message: 'Failed to save subscription config' });
  }
});

// Mark day as delivered for all active subscriptions
app.post('/api/subscriptions/mark-day-delivered', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    
    // Get all active subscription orders
    const { data: orders, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .eq('status', 'dispatched');

    if (fetchError) {
      throw fetchError;
    }

    let updatedCount = 0;

    // Update each order's delivery dates
    for (const order of orders) {
      let deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];

      // Find today's delivery and mark it as delivered
      let updated = false;
      deliveryDates = deliveryDates.map(d => {
        if (d.date === today && d.status === 'pending') {
          updated = true;
          return { ...d, status: 'delivered' };
        }
        return d;
      });

      // Update the order if any changes were made
      if (updated) {
        const { error: updateError } = await supabase
          .from('orders')
          .update({
            delivery_dates: JSON.stringify(deliveryDates)
          })
          .eq('id', order.id);

        if (!updateError) {
          updatedCount++;
        }
      }
    }

    console.log(`Marked ${updatedCount} subscriptions as delivered for ${today}`);
    res.json({ 
      success: true, 
      message: `Successfully marked ${updatedCount} subscription(s) as delivered`,
      updatedCount,
      date: today
    });
  } catch (error) {
    console.error('Error marking day delivered:', error);
    res.status(500).json({ success: false, message: 'Failed to mark deliveries', error: error.message });
  }
});

// Mark subscription delivery as delivered
app.post('/api/orders/:orderId/mark-delivery', async (req, res) => {
  try {
    const { orderId } = req.params;
    const { date } = req.body;
    
    if (!date) {
      return res.status(400).json({ success: false, message: 'Date is required' });
    }

    // Fetch the order
    const { data: order, error: fetchError } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (fetchError || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Parse delivery dates
    let deliveryDates = typeof order.delivery_dates === 'string' 
      ? JSON.parse(order.delivery_dates) 
      : order.delivery_dates || [];

    // Find and update the specific date
    const dateIndex = deliveryDates.findIndex(d => d.date === date);
    if (dateIndex === -1) {
      return res.status(404).json({ success: false, message: 'Delivery date not found' });
    }

    deliveryDates[dateIndex] = {
      ...deliveryDates[dateIndex],
      status: 'delivered',
      delivered_at: new Date().toISOString()
    };

    // Update the order
    const { data: updatedOrder, error: updateError } = await supabase
      .from('orders')
      .update({ 
        delivery_dates: JSON.stringify(deliveryDates),
        updated_at: new Date().toISOString()
      })
      .eq('id', orderId)
      .select()
      .single();

    if (updateError) {
      console.error('Error updating delivery status:', updateError);
      return res.status(500).json({ success: false, message: 'Failed to update delivery status' });
    }

    res.json({ success: true, data: updatedOrder });
  } catch (error) {
    console.error('Error marking delivery:', error);
    res.status(500).json({ success: false, message: 'Failed to mark delivery', error: error.message });
  }
});

// Get next day subscription deliveries for partner
app.get('/api/orders/partner/next-day-deliveries', async (req, res) => {
  try {
    // Get tomorrow's date
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    const tomorrowDate = tomorrow.toISOString().split('T')[0];

    // Fetch all active subscription orders
    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .gte('subscription_end_date', tomorrowDate)
      .lte('subscription_start_date', tomorrowDate);

    if (error) {
      console.error('Error fetching next day deliveries:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch deliveries' });
    }

    // Filter orders that have pending delivery for tomorrow
    const nextDayDeliveries = orders.filter(order => {
      const deliveryDates = typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || [];
      
      return deliveryDates.some(d => d.date === tomorrowDate && d.status === 'pending');
    }).map(order => ({
      ...order,
      items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
      delivery_dates: typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates
    }));

    res.json({ success: true, data: nextDayDeliveries, date: tomorrowDate });
  } catch (error) {
    console.error('Error fetching next day deliveries:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch deliveries', error: error.message });
  }
});

// Get subscription order details with delivery tracking
app.get('/api/orders/:orderId/subscription-details', async (req, res) => {
  try {
    const { orderId } = req.params;

    const { data: order, error } = await supabase
      .from('orders')
      .select('*')
      .eq('id', orderId)
      .single();

    if (error || !order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Parse JSON fields
    const parsedOrder = {
      ...order,
      items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
      delivery_dates: typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || []
    };

    // Calculate remaining days (excluding Sundays)
    const today = new Date().toISOString().split('T')[0];
    const remainingDeliveries = parsedOrder.delivery_dates.filter(
      d => d.date >= today && d.status === 'pending'
    );

    res.json({ 
      success: true, 
      data: parsedOrder,
      remainingDays: remainingDeliveries.length,
      deliveredDays: parsedOrder.delivery_dates.filter(d => d.status === 'delivered').length
    });
  } catch (error) {
    console.error('Error fetching subscription details:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscription details', error: error.message });
  }
});

// Get all subscriptions for partner
app.get('/api/orders/partner/subscriptions', async (req, res) => {
  try {
    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching subscriptions:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch subscriptions' });
    }

    const parsedOrders = orders.map(order => ({
      ...order,
      items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
      delivery_dates: typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || []
    }));

    res.json({ success: true, data: parsedOrders });
  } catch (error) {
    console.error('Error fetching subscriptions:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscriptions', error: error.message });
  }
});

// Get all subscriptions for admin
app.get('/api/orders/admin/subscriptions', async (req, res) => {
  try {
    const { data: orders, error } = await supabase
      .from('orders')
      .select('*')
      .eq('is_subscription', true)
      .order('order_date', { ascending: false });

    if (error) {
      console.error('Error fetching subscriptions:', error);
      return res.status(500).json({ success: false, message: 'Failed to fetch subscriptions' });
    }

    const parsedOrders = orders.map(order => ({
      ...order,
      items: typeof order.items === 'string' ? JSON.parse(order.items) : order.items,
      delivery_dates: typeof order.delivery_dates === 'string' 
        ? JSON.parse(order.delivery_dates) 
        : order.delivery_dates || []
    }));

    res.json({ success: true, data: parsedOrders });
  } catch (error) {
    console.error('Error fetching subscriptions:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch subscriptions', error: error.message });
  }
});

// =======================
// COUPON ENDPOINTS
// =======================

// Get all products by category (for coupon management)
// Returns products from database (fruits, packs) + static bowls
app.get('/api/products/by-category/:category', async (req, res) => {
  try {
    const { category } = req.params;
    let products = [];
    
    if (category === 'fruit') {
      const { data, error } = await supabase
        .from('fruits')
        .select('id, name, price')
        .order('name');
      
      if (error) throw error;
      products = (data || []).map(f => ({
        id: String(f.id),
        name: f.name,
        price: f.price,
        type: 'fruit'
      }));
    } else if (category === 'pack') {
      const { data, error } = await supabase
        .from('packs')
        .select('id, pack_name, cost')
        .order('pack_name');
      
      if (error) throw error;
      products = (data || []).map(p => ({
        id: String(p.id),
        name: p.pack_name,
        price: p.cost,
        type: 'pack'
      }));
    } else if (category === 'bowl') {
      // Bowls are static data (from productsData.js on frontend)
      // Define them here for the API
      products = [
        { id: '101', name: 'Vit C Bowl - Solo', price: 89, type: 'bowl' },
        { id: '102', name: 'Vit C Bowl - Duo', price: 158, type: 'bowl' },
        { id: '103', name: 'Standard Bowl - Solo', price: 69, type: 'bowl' },
        { id: '104', name: 'Standard Bowl - Duo', price: 138, type: 'bowl' }
      ];
    } else {
      return res.status(400).json({ 
        success: false, 
        message: 'Invalid category. Must be: fruit, pack, or bowl' 
      });
    }
    
    res.json({ success: true, products });
  } catch (error) {
    console.error('Error fetching products by category:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch products' });
  }
});

// Get all coupons (Admin)
app.get('/api/admin/coupons', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('coupons')
      .select('*')
      .order('created_at', { ascending: false });
    
    if (error) throw error;
    
    res.json({ success: true, coupons: data });
  } catch (error) {
    console.error('Error fetching coupons:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch coupons' });
  }
});

// Create coupon (Admin) - SIMPLIFIED for Solo Packs only
app.post('/api/admin/coupons', async (req, res) => {
  try {
    const { couponCode, discountType, discountValue } = req.body;
    
    // Validate required fields
    if (!couponCode || !discountType || !discountValue) {
      return res.status(400).json({ 
        success: false, 
        message: 'Required fields: couponCode, discountType, discountValue' 
      });
    }
    
    // Validate discount type
    if (!['percentage', 'flat'].includes(discountType)) {
      return res.status(400).json({ 
        success: false, 
        message: 'discountType must be either "percentage" or "flat"' 
      });
    }
    
    // Validate discount value
    const discountVal = parseFloat(discountValue);
    if (isNaN(discountVal) || discountVal <= 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Discount value must be a positive number' 
      });
    }
    
    if (discountType === 'percentage' && discountVal > 100) {
      return res.status(400).json({ 
        success: false, 
        message: 'Percentage discount cannot exceed 100%' 
      });
    }
    
    // Check if coupon code already exists
    const { data: existing } = await supabase
      .from('coupons')
      .select('coupon_code')
      .eq('coupon_code', couponCode.toUpperCase())
      .maybeSingle();
    
    if (existing) {
      return res.status(400).json({ 
        success: false, 
        message: 'Coupon code already exists' 
      });
    }
    
    // Insert coupon - use only existing columns
    const { data, error } = await supabase
      .from('coupons')
      .insert([{
        coupon_code: couponCode.toUpperCase(),
        product_name: 'Vit C Pack - Solo, Standard Pack - Solo',
        product_type: 'pack',
        discount_type: discountType,
        discount_value: discountVal,
        is_active: true
      }])
      .select()
      .single();
    
    if (error) {
      console.error('Supabase insert error:', error);
      throw error;
    }
    
    res.json({ success: true, coupon: data, message: 'Coupon created successfully' });
  } catch (error) {
    console.error('Error creating coupon:', error);
    res.status(500).json({ success: false, message: error.message || 'Failed to create coupon' });
  }
});

// Update coupon status (Admin)
app.put('/api/admin/coupons/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const { isActive, discountType, discountValue } = req.body;
    
    const updateData = { updated_at: new Date().toISOString() };
    
    if (typeof isActive === 'boolean') {
      updateData.is_active = isActive;
    }
    
    if (discountType) {
      updateData.discount_type = discountType;
    }
    
    if (discountValue) {
      updateData.discount_value = parseFloat(discountValue);
    }
    
    const { data, error } = await supabase
      .from('coupons')
      .update(updateData)
      .eq('id', id)
      .select()
      .single();
    
    if (error) throw error;
    
    res.json({ success: true, coupon: data, message: 'Coupon updated successfully' });
  } catch (error) {
    console.error('Error updating coupon:', error);
    res.status(500).json({ success: false, message: 'Failed to update coupon' });
  }
});

// Delete coupon (Admin)
app.delete('/api/admin/coupons/:id', async (req, res) => {
  try {
    const { id } = req.params;
    
    const { error } = await supabase
      .from('coupons')
      .delete()
      .eq('id', id);
    
    if (error) throw error;
    
    res.json({ success: true, message: 'Coupon deleted successfully' });
  } catch (error) {
    console.error('Error deleting coupon:', error);
    res.status(500).json({ success: false, message: 'Failed to delete coupon' });
  }
});

// Validate coupon (Customer - used during checkout)
// Coupons apply ONLY to Solo packs (Vit C Pack - Solo, Standard Pack - Solo)
app.post('/api/coupon/validate', async (req, res) => {
  try {
    const { couponCode, cartItems } = req.body;
    
    // Solo packs that are eligible for coupons
    const SOLO_PACK_NAMES = ['Vit C Pack - Solo', 'Standard Pack - Solo'];
    
    // Validate input
    if (!couponCode || typeof couponCode !== 'string') {
      return res.status(400).json({ 
        success: false, 
        message: 'Coupon code is required' 
      });
    }
    
    if (!cartItems || !Array.isArray(cartItems) || cartItems.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Cart items are required' 
      });
    }
    
    console.log('Validating coupon:', couponCode.toUpperCase());
    console.log('Cart items:', JSON.stringify(cartItems, null, 2));
    
    // Fetch the coupon
    const { data: coupon, error } = await supabase
      .from('coupons')
      .select('*')
      .eq('coupon_code', couponCode.toUpperCase())
      .maybeSingle();
    
    if (error) {
      console.error('Supabase error:', error);
      throw error;
    }
    
    // Check if coupon exists
    if (!coupon) {
      return res.status(404).json({ 
        success: false, 
        message: 'Invalid coupon code' 
      });
    }
    
    console.log('Found coupon:', JSON.stringify(coupon, null, 2));
    
    // Check if coupon is active
    if (!coupon.is_active) {
      return res.status(400).json({ 
        success: false, 
        message: 'This coupon is no longer active' 
      });
    }
    
    // Find all eligible items in cart - ONLY Solo packs
    const eligibleItems = cartItems.filter(item => {
      const itemName = item.name || '';
      
      // Check if item name matches any Solo pack
      const isSoloPack = SOLO_PACK_NAMES.some(soloPack => 
        itemName.toLowerCase() === soloPack.toLowerCase()
      );
      
      console.log(`Item "${itemName}": isSoloPack=${isSoloPack}`);
      
      return isSoloPack;
    });
    
    console.log('Eligible items:', eligibleItems.length);
    
    if (eligibleItems.length === 0) {
      return res.status(400).json({ 
        success: false, 
        message: 'Coupon valid only for: Vit C Pack - Solo, Standard Pack - Solo. Add a Solo pack to your cart to use this coupon.',
        eligibleProducts: SOLO_PACK_NAMES
      });
    }
    
    // Calculate discount for eligible items only
    const eligibleTotal = eligibleItems.reduce((sum, item) => {
      const price = parseFloat(item.price) || 0;
      const quantity = parseInt(item.quantity) || 1;
      return sum + (price * quantity);
    }, 0);
    
    let discountAmount = 0;
    
    if (coupon.discount_type === 'percentage') {
      discountAmount = Math.round((eligibleTotal * coupon.discount_value) / 100);
    } else {
      // Flat discount
      discountAmount = Math.min(coupon.discount_value, eligibleTotal);
    }
    
    // Ensure discount doesn't exceed eligible total
    discountAmount = Math.min(discountAmount, eligibleTotal);
    
    // Calculate totals
    const originalTotal = cartItems.reduce((sum, item) => {
      const price = parseFloat(item.price) || 0;
      const quantity = parseInt(item.quantity) || 1;
      return sum + (price * quantity);
    }, 0);
    const finalTotal = originalTotal - discountAmount;
    
    console.log('Coupon validation result:', {
      eligibleItems: eligibleItems.map(i => i.name),
      eligibleTotal,
      discountAmount,
      originalTotal,
      finalTotal
    });
    
    res.json({
      success: true,
      message: `Coupon applied! ₹${discountAmount} off on ${eligibleItems.map(i => i.name).join(', ')}`,
      coupon: {
        code: coupon.coupon_code,
        category: 'pack',
        applicableProducts: ['1', '3'],
        applicableProductNames: SOLO_PACK_NAMES,
        discountType: coupon.discount_type,
        discountValue: coupon.discount_value
      },
      eligibleItems: eligibleItems.map(item => ({
        id: item.id,
        name: item.name,
        price: item.price,
        quantity: item.quantity
      })),
      pricing: {
        eligibleTotal,
        discountAmount,
        originalTotal,
        finalTotal
      }
    });
  } catch (error) {
    console.error('Error validating coupon:', error);
    res.status(500).json({ success: false, message: 'Failed to validate coupon. Please try again.' });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'OK', message: 'Server is running' });
});

// Root route - helps verify backend is accessible
app.get('/', (req, res) => {
  res.json({ 
    status: 'OK', 
    message: 'NIVA Backend API is running',
    version: '1.0.0',
    endpoints: {
      health: '/health',
      customers: '/api/customers/:id',
      orders: '/api/customer/order'
    }
  });
});

// Handle 404 - Return JSON instead of HTML for API routes
app.use('/api/*', (req, res) => {
  res.status(404).json({ 
    success: false, 
    error: 'API endpoint not found',
    path: req.originalUrl 
  });
});

app.listen(PORT, () => {
  console.log(`Server is running on port ${PORT}`);
});
