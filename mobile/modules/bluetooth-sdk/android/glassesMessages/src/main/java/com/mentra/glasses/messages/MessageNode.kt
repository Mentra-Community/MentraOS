package com.mentra.glasses.messages

import java.util.IdentityHashMap
import java.util.concurrent.Executor
import java.util.concurrent.RejectedExecutionException
import org.json.JSONObject

/** A link's way to carry whole messages to the next node. The host implements it. */
interface MessageLink {
    val name: String

    /**
     * A stable executor for draining queued messages when [send] can block. Return the same
     * instance on each call so the pump recognizes its worker. Acks run on the link's reader
     * and explicit [MessageNode.Options.link] sends stay on their caller.
     */
    val pumpExecutor: Executor?
        get() = null

    /**
     * How many frames it holds at once, until [MessageNode.linkSent] frees them; a link that
     * buffers on its own (a socket) takes any number.
     */
    val window: Int
        get() = Int.MAX_VALUE

    /**
     * How many bytes for [to] it may hold until [to] acknowledges them: what the node that passes
     * them on has room for (the BES, whose link to the phone is slower than its link here).
     */
    fun unackedBytes(to: String): Int = Int.MAX_VALUE

    fun isUp(): Boolean

    /** Hands one frame to the link; false when it can't take it now. */
    fun send(frame: String): Boolean
}

/** Time, and work later. Tests drive it by hand. */
interface MessageClock {
    fun now(): Long

    /** Runs [work] after [delayMs]; the returned function cancels it. */
    fun schedule(delayMs: Long, work: () -> Unit): () -> Unit
}

/** The error codes a send, a file or a request ends with (besides a node's own). */
object Codes {
    /** It never got there: no route, or nothing acknowledged it within 30 s. */
    const val UNREACHABLE = "unreachable"
    const val TIMEOUT = "timeout"
    const val PEER_RESTARTED = "peer_restarted"
    const val UNKNOWN_TYPE = "unknown_type"
    const val FAILED = "failed"
    /** A newer message with the same destination and key replaced it while queued. */
    const val SUPERSEDED = "superseded"
    /** Its ttl passed while it was queued. */
    const val EXPIRED = "expired"
    const val TOO_LARGE = "too_large"
}

/**
 * One node of the glasses messages (design_docs/platform/connectivity/glasses-messages): the phone,
 * or the ASG client on the glasses; the BES runs the same in C. The same cases
 * (test-cases/glasses-messages.json) run on every implementation.
 *
 * Messages wait in one queue per destination, served by priority and in order within one, by the
 * first route to the destination that is up, a window at a time. A message ends when its
 * destination acknowledges it; one its link lost goes back to the head of its queue for the next
 * route up, and one not acknowledged [giveUpMs] after it was queued fails [Codes.UNREACHABLE].
 * Requests get zero or more progress answers, then one final; a request's timeout starts once it
 * is acknowledged, and each progress restarts it. Messages to another node pass on unchanged. A
 * node that comes back with a new session restarted: the requests waiting on its old one are rejected.
 */
class MessageNode(
    val self: String,
    private val clock: MessageClock,
    /** This node's session: random, new each time its process starts. */
    val ses: Long = (0L..0xFFFF_FFFFL).random(),
    private val giveUpMs: Long = GIVE_UP_MS,
    /**
     * Nodes on the same board (the ASG's BES): what is for them waits until they acknowledge it,
     * however long, through their restarts and the link's: it never fails [Codes.UNREACHABLE] or
     * [Codes.EXPIRED].
     */
    private val reliable: Set<String> = emptySet(),
) {
    /**
     * What a message's sender may set; the rest comes from the type. [link] is the transport's own
     * to set: this one takes the message ahead of the route while it is up.
     */
    data class Options
        @JvmOverloads
        constructor(val pri: Int? = null, val key: String? = null, val ttl: Long? = null, val link: String? = null)

    /** How a send ended: acknowledged over [link], or failed with [code]. */
    data class Result(val link: String?, val code: String?, val reason: String?) {
        val acked: Boolean
            get() = code == null
    }

    /** How a request ended: [body] from its ok, or the error's [code] and [message]. */
    data class Answer(val body: JSONObject?, val code: String?, val message: String?) {
        val ok: Boolean
            get() = code == null
    }

    /** An event from another node, and the link it came on. */
    data class Event(val from: String, val type: String, val body: JSONObject, val link: String)

    /**
     * A request from another node, with what it takes to answer it: hold it while the work goes
     * on, on any thread. Its answers go back with its priority; after its final, nothing more does.
     */
    inner class Request internal constructor(
        val from: String,
        val type: String,
        val body: JSONObject,
        private val rses: Long,
        /** Its envelope id, which a legacy edge hands the old handler to correlate the reply. */
        val id: Long,
        private val pri: Int,
    ) {
        @Volatile private var answered = false

        fun progress(body: JSONObject) {
            if (!answered) answer(Envelope.Kind.PROGRESS, body)
        }

        fun ok(body: JSONObject = JSONObject()) {
            if (claim()) answer(Envelope.Kind.OK, body)
        }

        fun fail(code: String, message: String) {
            if (claim()) answer(Envelope.Kind.ERROR, JSONObject().put("code", code).put("message", message))
        }

        /** An err whose body says more than its code. */
        fun fail(body: JSONObject) {
            if (claim()) answer(Envelope.Kind.ERROR, body)
        }

        private fun claim(): Boolean =
            synchronized(this) {
                if (answered) return false
                answered = true
                true
            }

        private fun answer(kind: String, body: JSONObject) {
            post(Envelope(to = from, from = self, ses = ses, kind = kind, id = id, rses = rses, pri = pri, body = body), null) {}
        }
    }

    private class Entry(var message: Envelope, val expiresAt: Long?, val done: ((Result) -> Unit)?, val forwarded: Boolean) {
        /** The link it is on until acknowledged; null while queued. */
        var link: MessageLink? = null
        /** Its size on the link, with what a node that passes it on adds to hold it. */
        val held: Int by lazy { message.encode().toByteArray().size + HOLD_OVERHEAD }
        var cancelGiveUp: (() -> Unit)? = null
    }

    private class Outstanding(
        val to: String,
        val type: String,
        val timeoutMs: Long,
        val onProgress: (JSONObject) -> Unit,
        val done: (Answer) -> Unit,
    ) {
        var cancelTimeout: (() -> Unit)? = null
        /** The session of [to] that acknowledged it; a later one still answers it. */
        var heardBy: Long? = null
        /** Its message, sent again if a reliable node restarts before answering. */
        var sent: Entry? = null
        var delivered = false
    }

    private val lock = Any()
    private val routes = HashMap<String, List<MessageLink>>()
    private val queues = LinkedHashMap<String, Array<ArrayDeque<Entry>>>()
    /** Own messages not yet acknowledged, queued or on a link, by seq. */
    private val pending = HashMap<Long, Entry>()
    private val load = IdentityHashMap<MessageLink, Int>()
    private var nextSeq = 0L
    private var nextId = 0L
    private val requests = HashMap<Long, Outstanding>()
    private val sessions = HashMap<String, Long>()
    /** Each node's sessions before its current one: their late messages are dropped. */
    private val retired = HashMap<String, ArrayDeque<Long>>()
    private val repeats = HashMap<String, RepeatFilter>()
    /** Per sender, the session of the last message forwarded from it. */
    private val forwardedSessions = HashMap<String, Long>()
    private val eventListeners = java.util.concurrent.CopyOnWriteArrayList<(Event) -> Unit>()
    private val sessionListeners = java.util.concurrent.CopyOnWriteArrayList<(String) -> Unit>()
    private val handlers = java.util.concurrent.ConcurrentHashMap<String, (Request) -> Unit>()
    private var pumping = false
    private var pumpAgain = false

    /**
     * The links that reach [to], first choice first. What one no longer among them held for [to]
     * goes back to its queue: the BES losing the phone leaves the UART link up.
     */
    fun setRoutes(to: String, links: List<MessageLink>) {
        synchronized(lock) {
            routes[to] = links
            requeue(pending.values.filter { it.message.to == to && it.link != null && it.link !in links })
        }
        pump()
    }

    /** Whether a route to [to] is up now. */
    fun reachable(to: String): Boolean = synchronized(lock) { routes[to].orEmpty() }.any { it.isUp() }

    /** Hears other nodes' events until the returned function is called. */
    fun addEventListener(listener: (Event) -> Unit): () -> Unit {
        eventListeners += listener
        return { eventListeners -= listener }
    }

    /**
     * Told of each message for this node that nothing took: a request with no handler, an event
     * with no listener, an answer for no pending request. By default it prints [unhandledLine],
     * which the lab's runs look for; a host sets its own log.
     */
    @Volatile var onUnhandled: (type: String, from: String, id: Long) -> Unit = { type, from, id ->
        println(unhandledLine(type, from, id))
    }

    /** [node]'s current session: the `ses` of its last message here; null before one. */
    fun session(node: String): Long? = synchronized(lock) { sessions[node] }

    /** Hears a node that restarted, by name, until the returned function is called. */
    fun addSessionListener(listener: (String) -> Unit): () -> Unit {
        sessionListeners += listener
        return { sessionListeners -= listener }
    }

    /** Answers requests of [type]; without a handler they fail [Codes.UNKNOWN_TYPE]. Null removes it. */
    fun handle(type: String, handler: ((Request) -> Unit)?) {
        if (handler == null) handlers.remove(type) else handlers[type] = handler
    }

    /** Sends event [type] to [to]; [done] hears once whether it was acknowledged. */
    fun send(to: String, type: String, body: JSONObject, options: Options = Options(), done: (Result) -> Unit) {
        post(Envelope(to = to, from = self, ses = ses, kind = Envelope.Kind.EVENT, type = type, body = body), options, done)
    }

    /**
     * Requests [type] of [to]; [done] hears once its ok or its error: [Codes.UNREACHABLE] when it
     * never arrived, [Codes.TIMEOUT] when no answer came [timeoutMs] after it arrived or after its
     * last progress.
     */
    fun request(
        to: String,
        type: String,
        body: JSONObject,
        options: Options = Options(),
        timeoutMs: Long = REQUEST_TIMEOUT_MS,
        onProgress: (JSONObject) -> Unit = {},
        done: (Answer) -> Unit,
    ) {
        val (id, entry) =
            synchronized(lock) {
                val id = ++nextId
                val entry = Outstanding(to, type, timeoutMs, onProgress, done)
                requests[id] = entry
                id to entry
            }
        val message = Envelope(to = to, from = self, ses = ses, kind = Envelope.Kind.REQUEST, type = type, id = id, body = body)
        entry.sent = post(message, options) { result ->
            if (result.acked) {
                entry.delivered = true
                armTimeout(id, entry)
            } else {
                finish(id, Answer(null, result.code, result.reason))
            }
        }
    }

    /** A link sent [count] frames it took: its window has room again. */
    fun linkSent(link: MessageLink, count: Int) {
        synchronized(lock) { load[link] = maxOf(0, (load[link] ?: 0) - count) }
        pump()
    }

    /**
     * A link came up or went down; links call it on each edge. What a lost link held goes back to
     * the head of its queue, and what waits goes on the routes up now.
     */
    fun linkChanged() {
        synchronized(lock) {
            val lost = pending.values.filter { entry -> entry.link?.isUp() == false }
            for (entry in lost.sortedByDescending { it.message.seq }) {
                entry.link?.let { load[it] = 0 }
                entry.link = null
                queueOf(entry.message.to)[entry.message.pri].addFirst(entry)
            }
            load.keys.filter { !it.isUp() }.forEach { load[it] = 0 }
        }
        pump()
    }

    /**
     * [link] lost the frames it held without going down (a reset that starts its numbering again):
     * what it took and wasn't acknowledged goes back to the head of its queue, in order, to go
     * again. The destination takes a repeat once. A request already answered is done, and isn't
     * sent again: its answer is all it was for, and some (a firmware update) mustn't run twice.
     */
    fun linkLost(link: MessageLink) {
        synchronized(lock) {
            requeue(pending.values.filter { it.link === link })
            load[link] = 0
        }
        pump()
    }

    /** Under the lock: puts back what a link lost, in order, but for requests already answered. */
    private fun requeue(lost: List<Entry>) {
        for (entry in lost.sortedByDescending { it.message.seq }) {
            val id = entry.message.id
            if (entry.message.kind == Envelope.Kind.REQUEST && id != null && requests[id] == null) {
                pending.remove(entry.message.seq)
                entry.cancelGiveUp?.invoke()
                continue
            }
            entry.link = null
            queueOf(entry.message.to)[entry.message.pri].addFirst(entry)
        }
    }

    /**
     * [link] took [frame] from [send][MessageLink.send] and then failed to write it (a link that
     * writes later): it goes back to the head of its queue, to go again.
     */
    fun sendFailed(link: MessageLink, frame: String) {
        val seq =
            try {
                Envelope.parse(frame).takeIf { it.from == self }?.seq
            } catch (_: Envelope.Invalid) {
                null
            } ?: return
        synchronized(lock) {
            val entry = pending[seq] ?: return
            if (entry.link !== link) return
            entry.link = null
            queueOf(entry.message.to)[entry.message.pri].addFirst(entry)
        }
        pump()
    }

    /** The text of a frame [link] carried: false when it isn't an envelope. */
    fun receive(text: String, link: MessageLink): Boolean {
        val message =
            try {
                Envelope.parse(text)
            } catch (_: Envelope.Invalid) {
                return false
            }
        receive(message, link)
        return true
    }

    fun receive(message: Envelope, link: MessageLink) {
        if (message.to != self) return forward(message)
        if (message.kind == Envelope.Kind.ACK) {
            if (message.rses == ses) acked(message.ack!!, link, message.ses)
            return
        }
        if (message.kind !in Envelope.Kind.KNOWN) return
        // Acknowledge every copy, so a sender whose ack was lost stops; deliver once.
        link.send(message.ackFrom(ses).encode())
        val seen =
            synchronized(lock) {
                val gone = retired.getOrPut(message.from) { ArrayDeque() }
                if (message.ses in gone) return // a late copy from before the node restarted
                val before = sessions.put(message.from, message.ses)
                val restarted = before != null && before != message.ses
                if (restarted) {
                    gone.addLast(before!!)
                    if (gone.size > 8) gone.removeFirst()
                }
                repeats.getOrPut(message.from) { RepeatFilter() }.firstTime(message.ses, message.seq!!) to restarted
            }
        if (seen.second) peerRestarted(message.from, message.ses)
        if (seen.first) deliver(message, link)
    }

    /**
     * Forgets the other nodes: what waits fails [Codes.UNREACHABLE] with [reason]. For when the
     * glasses the links reach are others, or none.
     */
    fun reset(reason: String) {
        val (lost, answers) =
            synchronized(lock) {
                val lost = pending.values.toList()
                pending.clear()
                queues.clear()
                load.clear()
                sessions.clear()
                retired.clear()
                repeats.clear()
                forwardedSessions.clear()
                lost to requests.keys.toList()
            }
        lost.sortedBy { it.message.seq }.forEach {
            it.cancelGiveUp?.invoke()
            it.done?.invoke(Result(null, Codes.UNREACHABLE, reason))
        }
        answers.forEach { finish(it, Answer(null, Codes.UNREACHABLE, reason)) }
    }

    /** Puts [message] in its queue, with this node's next sequence number. */
    private fun post(message: Envelope, options: Options?, done: ((Result) -> Unit)?): Entry? {
        val pri = options?.pri ?: if (message.kind == Envelope.Kind.EVENT || message.kind == Envelope.Kind.REQUEST) Priorities.of(self, message.type) else message.pri
        val replaced = ArrayList<Entry>()
        var direct: MessageLink? = null
        val entry =
            synchronized(lock) {
                val numbered = message.copy(seq = ++nextSeq, pri = pri, key = options?.key, ttl = options?.ttl)
                if (numbered.encode().toByteArray().size > Envelope.MAX_BYTES) {
                    null
                } else {
                    val entry = Entry(numbered, options?.ttl?.let { clock.now() + it }, done, forwarded = false)
                    numbered.key?.let { key -> replaced += removeQueued { !it.forwarded && it.message.to == numbered.to && it.message.key == key } }
                    direct = options?.link?.let { name -> routes[numbered.to].orEmpty().find { it.name == name && hasRoom(it) } }
                    enqueue(entry, direct)
                    entry
                }
            }
        if (entry == null) {
            done?.invoke(Result(null, Codes.TOO_LARGE, "${message.type ?: message.kind} is over ${Envelope.MAX_BYTES} bytes"))
            return null
        }
        replaced.forEach { it.done?.invoke(Result(null, Codes.SUPERSEDED, "replaced by a newer ${it.message.key}")) }
        direct?.let { if (!it.send(entry.message.encode())) refused(entry, it) }
        pump()
        return entry
    }

    /**
     * A sender's messages reach this node in order, so a new session from it means the old one is
     * gone: its messages still queued here are dropped, so none goes out after the new session's
     * and reads as a restart.
     */
    private fun forward(message: Envelope) {
        synchronized(lock) {
            if (routes[message.to] == null) return
            val before = forwardedSessions.put(message.from, message.ses)
            if (before != null && before != message.ses) {
                removeQueued { it.forwarded && it.message.from == message.from && it.message.ses != message.ses }
            }
            enqueue(Entry(message, null, null, forwarded = true))
        }
        pump()
    }

    /** Under the lock: [entry] waits for its route, or is on [link] at once. */
    private fun enqueue(entry: Entry, link: MessageLink? = null) {
        if (link == null) {
            queueOf(entry.message.to)[entry.message.pri].addLast(entry)
        } else {
            entry.link = link
            load[link] = (load[link] ?: 0) + 1
        }
        if (!entry.forwarded) pending[entry.message.seq!!] = entry
        if (entry.message.to !in reliable) entry.cancelGiveUp = clock.schedule(giveUpMs) { giveUp(entry) }
    }

    private fun queueOf(to: String) = queues.getOrPut(to) { Array(3) { ArrayDeque() } }

    /** Under the lock: removes the queued entries [matches] picks. */
    private fun removeQueued(matches: (Entry) -> Boolean): List<Entry> {
        val removed = ArrayList<Entry>()
        for (levels in queues.values) {
            for (queue in levels) {
                val it = queue.iterator()
                while (it.hasNext()) {
                    val entry = it.next()
                    if (matches(entry)) {
                        it.remove()
                        removed += entry
                    }
                }
            }
        }
        removed.forEach {
            it.cancelGiveUp?.invoke()
            if (!it.forwarded) pending.remove(it.message.seq)
        }
        return removed
    }

    private fun giveUp(entry: Entry) {
        synchronized(lock) {
            if (entry.forwarded) {
                queues[entry.message.to]?.get(entry.message.pri)?.remove(entry)
                return
            }
            if (pending[entry.message.seq] !== entry) return
            pending.remove(entry.message.seq)
            if (entry.link == null) queues[entry.message.to]?.get(entry.message.pri)?.remove(entry)
        }
        entry.done?.invoke(Result(null, Codes.UNREACHABLE, "not acknowledged in ${giveUpMs / 1000} s"))
        pump()
    }

    private fun acked(seq: Long, link: MessageLink, by: Long) {
        val entry =
            synchronized(lock) {
                val entry = pending.remove(seq) ?: return
                if (entry.link == null) queues[entry.message.to]?.get(entry.message.pri)?.remove(entry)
                if (!entry.forwarded && entry.message.kind == Envelope.Kind.REQUEST) {
                    entry.message.id?.let { requests[it]?.heardBy = by }
                }
                entry
            }
        entry.cancelGiveUp?.invoke()
        entry.done?.invoke(Result(link.name, null, null))
        pump()
    }

    /**
     * Hands queued messages to the links, one at a time: several threads may call it, and only
     * one sends while the others' calls make it go round again.
     */
    private fun pump() {
        synchronized(lock) {
            if (pumping) {
                pumpAgain = true
                return
            }
            pumping = true
        }
        drain(null, HashSet())
    }

    private sealed interface Next
    private data class Frame(val entry: Entry, val link: MessageLink) : Next
    private class Dispatch(val link: MessageLink, val executor: Executor) : Next

    private fun drain(worker: Executor?, refused: MutableSet<String>) {
        while (true) {
            val expired = ArrayList<Entry>()
            var stop = false
            val next =
                synchronized(lock) {
                    val next = nextFrame(refused, expired, worker)
                    if (next == null && expired.isEmpty()) {
                        if (pumpAgain) {
                            pumpAgain = false
                            refused.clear()
                        } else {
                            pumping = false
                            stop = true
                        }
                    }
                    next
                }
            expired.forEach { it.done?.invoke(Result(null, Codes.EXPIRED, "its ttl passed while queued")) }
            if (stop) return
            if (next == null) continue
            if (next is Dispatch) {
                // Keep the pump claimed, not the frame. While the writer is busy, new messages
                // stay in the existing queues and the route and deadlines are checked again.
                try {
                    next.executor.execute { drain(next.executor, refused) }
                    return
                } catch (_: RejectedExecutionException) {
                    refused += next.link.name
                    continue
                }
            }
            val (entry, link) = next as Frame
            if (!link.send(entry.message.encode())) {
                refused(entry, link)
                refused += link.name
            } else if (entry.forwarded) {
                entry.cancelGiveUp?.invoke()
            }
        }
    }

    /** [link] didn't take [entry]: it goes back to the head of its queue. */
    private fun refused(entry: Entry, link: MessageLink) {
        synchronized(lock) {
            load[link] = maxOf(0, (load[link] ?: 1) - 1)
            if (entry.forwarded || pending[entry.message.seq] === entry) {
                entry.link = null
                queueOf(entry.message.to)[entry.message.pri].addFirst(entry)
            }
        }
    }

    /** Under the lock: whether [link] is up with room in its window. */
    private fun hasRoom(link: MessageLink) = link.isUp() && (load[link] ?: 0) < link.window

    /** Under the lock: the next frame and the link to take it, or null. Collects [expired]. */
    private fun nextFrame(refused: Set<String>, expired: MutableList<Entry>, worker: Executor?): Next? {
        destinations@ for ((to, levels) in queues) {
            val link = routes[to].orEmpty().firstOrNull { it.isUp() } ?: continue
            if (link.name in refused || !hasRoom(link)) continue
            for (queue in levels) {
                while (true) {
                    val entry = queue.removeFirstOrNull() ?: break
                    if (entry.expiresAt != null && to !in reliable && clock.now() >= entry.expiresAt) {
                        entry.cancelGiveUp?.invoke()
                        if (!entry.forwarded && pending.remove(entry.message.seq) != null) expired += entry
                        continue
                    }
                    val limit = link.unackedBytes(to)
                    if (limit != Int.MAX_VALUE) {
                        val held = pending.values.sumOf { if (it.link === link && it.message.to == to) it.held else 0 }
                        if (held > 0 && held + entry.held > limit) {
                            queue.addFirst(entry) // it waits for an ack; other destinations don't
                            continue@destinations
                        }
                    }
                    val executor = link.pumpExecutor
                    if (executor != null && executor !== worker) {
                        queue.addFirst(entry)
                        return Dispatch(link, executor)
                    }
                    if (!entry.forwarded) entry.link = link
                    load[link] = (load[link] ?: 0) + 1
                    return Frame(entry, link)
                }
            }
        }
        return null
    }

    private fun deliver(message: Envelope, link: MessageLink) {
        val body = message.body ?: JSONObject()
        when (message.kind) {
            Envelope.Kind.EVENT -> {
                if (eventListeners.isEmpty()) onUnhandled(message.type!!, message.from, message.seq!!)
                eventListeners.forEach { it(Event(message.from, message.type!!, body, link.name)) }
            }
            Envelope.Kind.REQUEST -> {
                val request = Request(message.from, message.type!!, body, message.ses, message.id!!, message.pri)
                val handler = handlers[message.type]
                if (handler == null) {
                    onUnhandled(message.type!!, message.from, message.id!!)
                    request.fail(JSONObject().put("code", Codes.UNKNOWN_TYPE).put("type", message.type))
                    return
                }
                try {
                    handler(request)
                } catch (e: Exception) {
                    request.fail(Codes.FAILED, e.message ?: e.javaClass.simpleName)
                }
            }
            else -> {
                if (message.rses != ses) return // an answer to this node before it restarted
                val id = message.id!!
                when (message.kind) {
                    Envelope.Kind.PROGRESS -> {
                        val entry = synchronized(lock) { requests[id] }
                        if (entry == null) return onUnhandled(message.kind, message.from, id)
                        entry.onProgress(body)
                        armTimeout(id, entry)
                    }
                    Envelope.Kind.OK -> if (!finish(id, Answer(body, null, null))) onUnhandled(message.kind, message.from, id)
                    else ->
                        if (!finish(id, Answer(body, body.optString("code", Codes.FAILED), body.optString("message")))) {
                            onUnhandled(message.kind, message.from, id)
                        }
                }
            }
        }
    }

    private fun armTimeout(id: Long, entry: Outstanding) {
        synchronized(lock) {
            if (requests[id] !== entry) return
            entry.cancelTimeout?.invoke()
            entry.cancelTimeout =
                clock.schedule(entry.timeoutMs) {
                    finish(id, Answer(null, Codes.TIMEOUT, "${entry.type} got no answer in ${entry.timeoutMs} ms"))
                }
        }
    }

    /** Ends request [id] with [answer]; false when no such request waits. */
    private fun finish(id: Long, answer: Answer): Boolean {
        val entry =
            synchronized(lock) {
                val entry = requests.remove(id) ?: return false
                // A copy still waiting to go again (to a restarted peer) has nothing left to do.
                entry.sent?.let { sent ->
                    if (sent.link == null && pending[sent.message.seq] === sent) {
                        pending.remove(sent.message.seq)
                        queues[sent.message.to]?.get(sent.message.pri)?.remove(sent)
                    }
                }
                entry
            }
        entry.cancelTimeout?.invoke()
        entry.done(answer)
        return true
    }

    /**
     * [node] came back with session [now]: what waited on it is lost there. A reliable node gets
     * the requests it took and hadn't answered again, ahead of its queue and in their order, as
     * if it had just booted and they were sent then; it has never seen them, so they aren't
     * repeats. For another node they fail [Codes.PEER_RESTARTED], but for those [now] already
     * acknowledged: acks don't tell a node's session here, so the new session's first message can be
     * their answer. All this happens before the listeners hear of the restart, so what they ask the
     * new session comes after.
     */
    private fun peerRestarted(node: String, now: Long) {
        if (node in reliable) {
            synchronized(lock) {
                // It has seen none of this. Its dedup takes a sequence only near the highest it has
                // seen, so what goes again is numbered again, the requests first, then what waits.
                val again =
                    requests.values
                        .filter { it.to == node && it.delivered }
                        .mapNotNull { it.sent }
                        .filter { !pending.containsKey(it.message.seq) }
                        .sortedBy { it.message.seq }
                val queue = queueOf(node)
                val waiting = queue.flatMap { level -> level.filter { !it.forwarded } }.sortedBy { it.message.seq }
                queue.forEach { level -> level.removeAll { !it.forwarded } }
                for (entry in again + waiting) {
                    pending.remove(entry.message.seq)
                    entry.message = entry.message.copy(seq = ++nextSeq)
                    entry.link = null
                    pending[entry.message.seq!!] = entry
                }
                for (entry in (again + waiting).asReversed()) queue[entry.message.pri].addFirst(entry)
                requests.values.filter { it.to == node && it.delivered }.forEach {
                    it.cancelTimeout?.invoke()
                    it.cancelTimeout = null
                }
            }
            sessionListeners.forEach { it(node) }
            // Not here: this is the link's reader, and sending waits for room only it frees.
            clock.schedule(0) { pump() }
            return
        }
        val lost =
            synchronized(lock) {
                requests.filterValues { it.to == node && it.heardBy != now }.keys.toList()
            }
        lost.forEach { finish(it, Answer(null, Codes.PEER_RESTARTED, "$node restarted")) }
        sessionListeners.forEach { it(node) }
    }

    companion object {
        const val REQUEST_TIMEOUT_MS = 10_000L
        const val GIVE_UP_MS = 30_000L
        /** What a node that passes a message on keeps with it: the BES's queue entry, rounded up. */
        private const val HOLD_OVERHEAD = 80

        /** The line a message nothing took is logged as: the gate's runs fail on any. */
        fun unhandledLine(type: String, from: String, id: Long) = "glasses message unhandled: $type from $from id $id"
    }
}

/**
 * Repeats of one node's messages: one resent on another link after its first copy landed arrives
 * twice. Remembers the last [window] sequence numbers of the node's current session.
 */
class RepeatFilter(private val window: Int = 512) {
    private var session: Long? = null
    private val seen = HashSet<Long>()
    private val order = ArrayDeque<Long>()

    /** True the first time [seq] of [session] arrives. A new session forgets the last one. */
    fun firstTime(session: Long, seq: Long): Boolean {
        if (session != this.session) {
            this.session = session
            seen.clear()
            order.clear()
        }
        if (!seen.add(seq)) return false
        order.addLast(seq)
        if (order.size > window) seen.remove(order.removeFirst())
        return true
    }
}
