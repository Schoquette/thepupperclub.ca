<?php

namespace App\Http\Controllers;

use App\Models\Conversation;
use App\Models\Message;
use App\Models\User;
use App\Services\NotificationDispatcher;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Support\Facades\Schema;
use Illuminate\Support\Facades\Storage;
use Symfony\Component\HttpFoundation\StreamedResponse;

class ConversationController extends Controller
{
    public function thread(Request $request, int $clientId): JsonResponse
    {
        $user = $request->user();

        if ($user->isClient()) {
            abort_unless($user->id === $clientId, 403);
        } elseif ($user->role === 'team_member') {
            $this->ensureTeamMemberOwnsClient($request, $clientId);
        }

        $conversation = Conversation::firstOrCreate(['user_id' => $clientId]);

        $this->ensureReplyColumn();

        $currentUserId = $user->id;
        // No pagination here: every consumer (web/mobile, admin/client)
        // just reads response.data with no page-2+ fetch anywhere, so a
        // paginate() cap silently hid any message past the cutoff once a
        // conversation grew past it.
        $messages = $conversation->messages()
            ->with(['sender:id,name,role', 'reactions', 'replyTo:id,sender_id,type,body', 'replyTo.sender:id,name'])
            ->orderBy('id')
            ->get();

        // Transform reactions into grouped summary
        $messages->transform(function ($msg) use ($currentUserId) {
            $grouped = $msg->reactions
                ->groupBy('emoji')
                ->map(fn($group, $emoji) => [
                    'emoji'         => $emoji,
                    'count'         => $group->count(),
                    'reacted_by_me' => $group->contains('user_id', $currentUserId),
                ])
                ->values();
            $msg->setRelation('reactions', $grouped);
            return $msg;
        });

        // Mark as read for requesting user
        if ($user->isClient()) {
            $conversation->messages()
                ->whereNull('read_at')
                ->where('sender_id', '!=', $user->id)
                ->update(['read_at' => now()]);
            $conversation->update(['unread_count_client' => 0]);
        } else {
            $conversation->messages()
                ->whereNull('read_at')
                ->where('sender_id', '!=', $user->id)
                ->update(['read_at' => now()]);
            $conversation->update(['unread_count_admin' => 0]);
        }

        return response()->json(['data' => $messages]);
    }

    public function sendMessage(Request $request, int $clientId): JsonResponse
    {
        $user = $request->user();

        if ($user->isClient()) {
            abort_unless($user->id === $clientId, 403);
        } elseif ($user->role === 'team_member') {
            $this->ensureTeamMemberOwnsClient($request, $clientId);
        }

        $request->validate([
            'body'          => 'nullable|string|max:5000',
            'reply_to_id'   => 'nullable|integer|exists:messages,id',
            'attachments'   => 'nullable|array|max:10',
            'attachments.*' => 'mimes:jpg,jpeg,png,gif,heic,heif,pdf,doc,docx|max:10240', // 10MB per file
        ]);

        $body        = trim((string) $request->input('body', ''));
        $hasFiles    = $request->hasFile('attachments');

        // Require at least one of: body text or attachments
        abort_if($body === '' && !$hasFiles, 422, 'Message must include text or an attachment.');

        $conversation = Conversation::firstOrCreate(['user_id' => $clientId]);

        // Store attachments locally and capture metadata
        $attachmentsMeta = [];
        if ($hasFiles) {
            foreach ($request->file('attachments') as $file) {
                $path = $file->store("photos/{$conversation->id}", 'local');
                $attachmentsMeta[] = [
                    'storage_path'  => $path,
                    'mime_type'     => $file->getMimeType(),
                    'original_name' => $file->getClientOriginalName(),
                    'size'          => $file->getSize(),
                ];
            }
        }

        $metadata = $attachmentsMeta ? ['attachments' => $attachmentsMeta] : null;

        $message = $conversation->messages()->create([
            'sender_id'   => $user->id,
            'type'        => 'text',
            'body'        => $body !== '' ? $body : null,
            'metadata'    => $metadata,
            'reply_to_id' => $request->reply_to_id,
        ]);

        if ($user->isClient()) {
            $conversation->increment('unread_count_admin');

            $adminPreview = $body !== ''
                ? $body
                : (count($attachmentsMeta) === 1 ? '📷 Photo' : '📷 ' . count($attachmentsMeta) . ' photos');
            try {
                app(\App\Services\AdminNotificationService::class)->clientMessageReceived($user, $adminPreview);
            } catch (\Throwable $e) {
                \Illuminate\Support\Facades\Log::warning("Admin message-notification failed: {$e->getMessage()}");
                try {
                    \App\Models\ErrorLog::create([
                        'user_id'    => $user->id,
                        'type'       => 'AdminMessageNotificationFailed',
                        'message'    => $e->getMessage(),
                        'context'    => ['conversation_id' => $conversation->id],
                        'created_at' => now(),
                    ]);
                } catch (\Throwable $logError) {}
            }
        } else {
            $conversation->increment('unread_count_client');

            // Notify client via their preferred channels
            $client = User::find($clientId);
            if ($client) {
                $emailPreview = $body !== ''
                    ? $body
                    : (count($attachmentsMeta) === 1 ? '📷 Photo' : '📷 ' . count($attachmentsMeta) . ' photos');

                // Embed first image attachment in email if present
                $inlineImages = [];
                $emailExtraHtml = '';
                $imageAttachments = array_values(array_filter(
                    $attachmentsMeta,
                    fn($a) => str_starts_with((string) ($a['mime_type'] ?? ''), 'image/')
                ));
                if (!empty($imageAttachments)) {
                    foreach ($imageAttachments as $i => $att) {
                        if (!Storage::disk('local')->exists($att['storage_path'])) continue;
                        $cid = "msg-{$message->id}-att-{$i}@thepupperclub.ca";
                        $inlineImages[] = [
                            'data'     => Storage::disk('local')->get($att['storage_path']),
                            'filename' => $att['original_name'] ?? "photo-{$i}.jpg",
                            'mime'     => $att['mime_type'] ?? 'image/jpeg',
                            'cid'      => $cid,
                        ];
                        $emailExtraHtml .= '<div style="text-align:center;margin:12px 0;">'
                            . '<img src="cid:' . $cid . '" alt="Photo" style="max-width:100%;height:auto;border-radius:12px;" />'
                            . '</div>';
                    }
                }

                $htmlBody = self::buildMessageEmailHtml(
                    $body !== '' ? e($body) : '',
                    $emailExtraHtml,
                );

                app(NotificationDispatcher::class)->notify(
                    $client,
                    'New message from The Pupper Club',
                    $emailPreview,
                    $htmlBody,
                    [],
                    $user->email,
                    type: 'messages',
                    inlineImages: $inlineImages,
                    copyOwner: false,
                );
            }
        }

        $conversation->update(['last_message_at' => now()]);

        return response()->json(['data' => $message->load('sender:id,name,role')], 201);
    }

    public function sendPhoto(Request $request, int $clientId): JsonResponse
    {
        $user = $request->user();

        if ($user->isClient()) {
            abort_unless($user->id === $clientId, 403);
        } elseif ($user->role === 'team_member') {
            $this->ensureTeamMemberOwnsClient($request, $clientId);
        }

        $request->validate([
            'photo' => 'required|file|image|max:10240',
        ]);

        $conversation = Conversation::firstOrCreate(['user_id' => $clientId]);

        $file  = $request->file('photo');
        $path  = $file->store("photos/{$conversation->id}", 'local');

        $message = $conversation->messages()->create([
            'sender_id' => $user->id,
            'type'      => 'photo',
            'body'      => $file->getClientOriginalName(),
            'metadata'  => [
                'storage_path'  => $path,
                'mime_type'     => $file->getMimeType(),
                'original_name' => $file->getClientOriginalName(),
            ],
        ]);

        if ($user->isClient()) {
            $conversation->increment('unread_count_admin');

            try {
                app(\App\Services\AdminNotificationService::class)->clientMessageReceived($user, '📷 Photo');
            } catch (\Throwable $e) {
                \Illuminate\Support\Facades\Log::warning("Admin message-notification failed: {$e->getMessage()}");
            }
        } else {
            $conversation->increment('unread_count_client');

            // Notify client via their preferred channels (include photo in email)
            $client = User::find($clientId);
            if ($client) {
                $cid = 'photo-' . $message->id . '@thepupperclub.ca';
                $htmlBody = self::buildPhotoEmailHtml($cid);
                $inlineImages = [];
                if (Storage::disk('local')->exists($path)) {
                    $inlineImages[] = [
                        'data'     => Storage::disk('local')->get($path),
                        'filename' => $file->getClientOriginalName(),
                        'mime'     => $file->getMimeType(),
                        'cid'      => $cid,
                    ];
                }
                app(NotificationDispatcher::class)->notify(
                    $client,
                    'New photo from The Pupper Club',
                    'You received a new photo message. Open the app to view it.',
                    $htmlBody,
                    [],
                    $user->email,
                    type: 'messages',
                    inlineImages: $inlineImages,
                    copyOwner: false,
                );
            }
        }

        $conversation->update(['last_message_at' => now()]);

        return response()->json(['data' => $message->load('sender:id,name,role')], 201);
    }

    public function servePhoto(Request $request, Message $message): StreamedResponse
    {
        $user         = $request->user();
        $conversation = $message->conversation;

        if ($user->isClient()) {
            abort_unless($conversation->user_id === $user->id, 403);
        } elseif ($user->role === 'team_member') {
            $this->ensureTeamMemberOwnsClient($request, (int) $conversation->user_id);
        }

        abort_unless($message->type === 'photo', 404);

        $meta = $message->metadata ?? [];
        $path = $meta['storage_path'] ?? null;

        abort_unless($path && Storage::disk('local')->exists($path), 404);

        return Storage::disk('local')->response(
            $path,
            $meta['original_name'] ?? 'photo.jpg',
            ['Content-Type' => $meta['mime_type'] ?? 'image/jpeg']
        );
    }

    public function serveMessageAttachment(Request $request, Message $message, int $index): StreamedResponse
    {
        $user         = $request->user();
        $conversation = $message->conversation;

        if ($user->isClient()) {
            abort_unless($conversation->user_id === $user->id, 403);
        } elseif ($user->role === 'team_member') {
            $this->ensureTeamMemberOwnsClient($request, (int) $conversation->user_id);
        }

        $attachments = $message->metadata['attachments'] ?? [];
        abort_unless(isset($attachments[$index]), 404);

        $att  = $attachments[$index];
        $path = $att['storage_path'] ?? null;
        abort_unless($path && Storage::disk('local')->exists($path), 404);

        return Storage::disk('local')->response(
            $path,
            $att['original_name'] ?? 'file',
            ['Content-Type' => $att['mime_type'] ?? 'application/octet-stream']
        );
    }

    public function editMessage(Request $request, Message $message): JsonResponse
    {
        $user = $request->user();

        abort_unless($message->sender_id === $user->id, 403);
        abort_unless($message->type === 'text', 422);
        abort_unless($message->created_at->diffInMinutes(now()) <= 120, 422);

        $request->validate(['body' => 'required|string|max:5000']);

        $message->update([
            'body'       => $request->body,
            'edited_at'  => now(),
        ]);

        return response()->json(['data' => $message->fresh('sender')]);
    }

    public function deleteMessage(Request $request, Message $message): JsonResponse
    {
        $user = $request->user();

        abort_unless($message->sender_id === $user->id, 403);
        abort_unless(in_array($message->type, ['text', 'photo']), 422);
        abort_unless($message->created_at->diffInMinutes(now()) <= 120, 422);

        $message->update(['deleted_at' => now()]);

        return response()->json(['message' => 'Message deleted.']);
    }

    public function toggleReaction(Request $request, Message $message): JsonResponse
    {
        $user         = $request->user();
        $conversation = Conversation::findOrFail($message->conversation_id);

        if ($user->isClient()) {
            abort_unless($conversation->user_id === $user->id, 403);
        } elseif ($user->role === 'team_member') {
            $this->ensureTeamMemberOwnsClient($request, (int) $conversation->user_id);
        }

        $data = $request->validate(['emoji' => 'required|string|max:20']);

        $existing = $message->reactions()
            ->where('user_id', $user->id)
            ->where('emoji', $data['emoji'])
            ->first();

        if ($existing) {
            $existing->delete();
        } else {
            $message->reactions()->create([
                'user_id' => $user->id,
                'emoji'   => $data['emoji'],
            ]);
        }

        $currentUserId = $user->id;
        $grouped = $message->fresh(['reactions'])->reactions
            ->groupBy('emoji')
            ->map(fn($group, $emoji) => [
                'emoji'         => $emoji,
                'count'         => $group->count(),
                'reacted_by_me' => $group->contains('user_id', $currentUserId),
            ])
            ->values();

        return response()->json(['data' => $grouped]);
    }

    public function markRead(Request $request, int $clientId, Message $message): JsonResponse
    {
        $user = $request->user();
        if ($user->isClient()) {
            abort_unless($user->id === $clientId, 403);
        } elseif ($user->role === 'team_member') {
            $this->ensureTeamMemberOwnsClient($request, $clientId);
        }
        abort_unless((int) $message->conversation->user_id === $clientId, 403);

        $message->update(['read_at' => now()]);

        return response()->json(['message' => 'Marked as read.']);
    }

    public function inbox(): JsonResponse
    {
        $conversations = Conversation::with(['user:id,name,email', 'user.dogs:id,user_id,name', 'lastMessage'])
            ->has('messages')
            ->orderByDesc('last_message_at')
            ->paginate(50);

        return response()->json($conversations);
    }

    public function updateStatus(Request $request, Conversation $conversation): JsonResponse
    {
        $request->validate(['status' => 'required|in:open,resolved,needs_follow_up']);
        $conversation->update(['status' => $request->status]);
        return response()->json(['data' => $conversation->fresh()]);
    }

    /**
     * A team_member may only read/send/react to conversations for clients
     * they're actually assigned to — checked against Appointment.assigned_to,
     * never trusted from the request. Matches the established pattern in
     * ReportCardController/ClientController/DogController.
     */
    private function ensureTeamMemberOwnsClient(Request $request, int $clientUserId): void
    {
        abort_unless(
            \App\Models\Appointment::where('user_id', $clientUserId)
                ->where('assigned_to', $request->user()->id)
                ->exists(),
            403,
            'You can only message your own assigned clients.'
        );
    }

    private function ensureReplyColumn(): void
    {
        try {
            if (!Schema::hasColumn('messages', 'reply_to_id')) {
                Schema::table('messages', function (\Illuminate\Database\Schema\Blueprint $table) {
                    $table->unsignedBigInteger('reply_to_id')->nullable()->after('metadata');
                    $table->foreign('reply_to_id')->references('id')->on('messages')->nullOnDelete();
                });
            }
        } catch (\Throwable $e) {
            \Illuminate\Support\Facades\Log::warning('ensureReplyColumn failed: ' . $e->getMessage());
            try {
                \App\Models\ErrorLog::create([
                    'type'       => 'ConversationSchemaHealFailed',
                    'message'    => $e->getMessage(),
                    'context'    => ['column' => 'reply_to_id'],
                    'created_at' => now(),
                ]);
            } catch (\Throwable $logError) {}
        }
    }

    /**
     * Build HTML body for photo message emails — embeds the photo inline.
     */
    private static function buildPhotoEmailHtml(string $cid): string
    {
        $portalUrl = 'https://thepupperclub.ca/client/messages';

        return '<div style="text-align:center;margin:16px 0;">'
            . '<img src="cid:' . $cid . '" alt="Photo" style="max-width:100%;height:auto;border-radius:12px;" />'
            . '</div>'
            . '<p style="margin-top:24px;color:#5a4a44;font-size:14px;">'
            . 'To write back, reply directly to this email, or click the button below to reply in the portal.'
            . '</p>'
            . '<div style="text-align:center;margin:28px 0;">'
            . '<a href="' . $portalUrl . '" style="'
            . 'display:inline-block;background:#3B2F2A;color:#F6F3EE;'
            . 'padding:14px 32px;border-radius:10px;text-decoration:none;'
            . 'font-weight:600;font-size:15px;letter-spacing:0.3px;'
            . '">Reply in Portal</a>'
            . '</div>';
    }

    /**
     * Build HTML body for message notification emails with reply instructions and portal button.
     * `$extraHtml` is appended after the text body — used to embed inline image CID references.
     */
    private static function buildMessageEmailHtml(string $messageContent, string $extraHtml = ''): string
    {
        $portalUrl = 'https://thepupperclub.ca/client/messages';

        $textBlock = $messageContent !== '' ? '<p>' . nl2br($messageContent) . '</p>' : '';

        return $textBlock
            . $extraHtml
            . '<p style="margin-top:24px;color:#5a4a44;font-size:14px;">'
            . 'To write back, reply directly to this email, or click the button below to reply in the portal.'
            . '</p>'
            . '<div style="text-align:center;margin:28px 0;">'
            . '<a href="' . $portalUrl . '" style="'
            . 'display:inline-block;background:#3B2F2A;color:#F6F3EE;'
            . 'padding:14px 32px;border-radius:10px;text-decoration:none;'
            . 'font-weight:600;font-size:15px;letter-spacing:0.3px;'
            . '">Reply in Portal</a>'
            . '</div>';
    }
}
