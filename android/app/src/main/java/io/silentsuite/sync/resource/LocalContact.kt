/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.resource

import android.content.ContentProviderOperation
import android.content.ContentValues
import android.net.Uri
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.GroupMembership
import android.provider.ContactsContract.CommonDataKinds.StructuredName
import android.provider.ContactsContract.RawContacts
import android.provider.ContactsContract.RawContacts.Data
import android.text.TextUtils
import at.bitfire.vcard4android.AndroidAddressBook
import at.bitfire.vcard4android.AndroidContact
import at.bitfire.vcard4android.AndroidContactFactory
import at.bitfire.vcard4android.BatchOperation
import at.bitfire.vcard4android.CachedGroupMembership
import at.bitfire.vcard4android.Contact
import at.bitfire.vcard4android.ContactsStorageException
import at.bitfire.vcard4android.GroupMethod.GROUP_VCARDS
import io.silentsuite.sync.Constants
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.UnknownProperties
import ezvcard.Ezvcard
import ezvcard.VCardVersion
import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.util.*

class LocalContact : AndroidContact, LocalAddress {
    companion object {
        init {
            Contact.productID = Constants.PRODID_BASE + " ez-vcard/" + Ezvcard.VERSION
        }

        /**
         * Whether this row's label-group memberships (vCard CATEGORIES) are complete. Cleared by the first
         * operation of every add/update; set only after a fully committed write or a successful upload.
         */
        internal const val COLUMN_UPLOAD = RawContacts.SYNC3
        const val COLUMN_CATEGORIES = ContactsContract.RawContacts.SYNC4
        const val CATEGORIES_CERTIFIED = "silentsuite.categories.v1"
        /** Uncertified, but a completed listing found no live server item for this row. */
        const val CATEGORIES_RELEASED = "silentsuite.categories.released.v1"
    }

    private var saveAsDirty = false // When true, the resource will be saved as dirty

    /** This address book's label groups (ID → title), read at most once per contact load. */
    private var categoryGroupTitles: Map<Long, String>? = null

    private fun categoryGroupTitles(): Map<Long, String> =
            categoryGroupTitles ?: ((addressBook as? LocalAddressBook)?.categoryGroups() ?: emptyMap())
                    .also { categoryGroupTitles = it }

    internal val cachedGroupMemberships: MutableSet<Long> = HashSet()
    internal val groupMemberships: MutableSet<Long> = HashSet()

    override// The same now
    val uuid: String?
        get() = contact?.uid

    override val isLocalOnly: Boolean
        get() = TextUtils.isEmpty(eTag)

    override val content: String
        get() {
            val contact: Contact
            contact = this.contact!!

            Logger.log.fine("Preparing upload of VCard resource")

            val os = ByteArrayOutputStream()
            contact.write(VCardVersion.V4_0, GROUP_VCARDS, os)

            return os.toString()
        }

    constructor(addressBook: AndroidAddressBook<LocalContact,*>, values: ContentValues)
            : super(addressBook, values) {}

    constructor(addressBook: AndroidAddressBook<LocalContact, *>, contact: Contact, uuid: String?, eTag: String?)
            : super(addressBook, contact, uuid, eTag) {}

    fun resetDirty() {
        val values = ContentValues(1)
        values.put(ContactsContract.RawContacts.DIRTY, 0)
        addressBook.provider?.update(rawContactSyncURI(), values, null, null)
    }

    private fun cleanSelection() = revisionSelection(
        AndroidContact.COLUMN_ETAG, eTag,
        "${RawContacts._ID}=? AND ${AndroidContact.COLUMN_FILENAME}=? AND ${RawContacts.DELETED}=0 AND ${cleanUpload(RawContacts.DIRTY, COLUMN_UPLOAD)}",
        arrayOf(requireNotNull(id).toString(), requireNotNull(fileName), UPLOAD_MARKER_PATTERN)
    )

    internal fun deleteClean() {
        val (where, args) = cleanSelection()
        if (addressBook.requireProvider().delete(addressBook.rawContactsSyncUri(), where, args) != 1)
            throw java.io.IOException("The row changed during download")
    }

    internal fun updateClean(data: Contact, revision: String) {
        val (where, args) = cleanSelection()
        eTag = revision
        super.update(data, BatchOperation.CpoBuilder.newAssert(addressBook.rawContactsSyncUri(), 1).withSelection(where, args))
        certifyCategories()
    }

    override fun deleteConfirmed() {
        val row = requireNotNull(id).toString()
        val revision = eTag
        val base = if (revision == null) "${AndroidContact.COLUMN_ETAG} IS NULL" else "${AndroidContact.COLUMN_ETAG}=?"
        val where = "${RawContacts._ID}=? AND ${AndroidContact.COLUMN_FILENAME}=? AND ${RawContacts.DELETED}!=0 AND $base"
        val identity = arrayOf(row, requireNotNull(fileName))
        val args = if (revision == null) identity else identity + revision
        if (addressBook.requireProvider().delete(addressBook.rawContactsSyncUri(), where, args) != 1)
            throw java.io.IOException("The deleted row changed during upload")
    }

    override fun resetDeleted() {
        val values = ContentValues(1)
        values.put(ContactsContract.RawContacts.DELETED, 0)
        addressBook.provider?.update(rawContactSyncURI(), values, null, null)
    }

    override fun captureUpload(itemUid: String, resume: String?): UploadSnapshot? {
        val rowId = requireNotNull(id)
        val guard = markerUpload(
            addressBook.requireProvider(), addressBook.rawContactsSyncUri(),
            "${RawContacts._ID}=? AND ${RawContacts.DELETED}=0 AND ${AndroidContact.COLUMN_FILENAME}=?",
            arrayOf(rowId.toString(), itemUid),
            COLUMN_UPLOAD, RawContacts.DIRTY, AndroidContact.COLUMN_ETAG,
            allowLegacyContactHash = true,
        ) { ContactsStorageException("The contacts provider rejected the upload guard") }
        val marker = guard.claim(resume) ?: return null
        val fresh = addressBook.findContactByID(rowId) as LocalContact
        val content = fresh.content
        val cleanValues = ContentValues(1).apply { put(COLUMN_CATEGORIES, CATEGORIES_CERTIFIED) }
        return UploadSnapshot(content, { fresh.hasPendingUpload() }, marker) { etag -> guard.acknowledge(marker, etag, cleanValues) }
    }

    internal fun hasPendingUpload(): Boolean =
        addressBook.requireProvider().query(addressBook.rawContactsSyncUri(),
            arrayOf(RawContacts.DIRTY, COLUMN_UPLOAD, RawContacts.DELETED),
            "${RawContacts._ID}=?", arrayOf(requireNotNull(id).toString()), null)?.use { cursor ->
            cursor.moveToNext() && (cursor.getInt(2) != 0 || isPendingUpload(cursor.getInt(0) != 0, cursor.getString(1)))
        } ?: throw ContactsStorageException("Couldn't read pending contact changes")

    override fun clearDirty(eTag: String?) {
        val values = ContentValues(3)
        if (eTag != null) {
            values.put(AndroidContact.COLUMN_ETAG, eTag)
        }
        values.put(ContactsContract.RawContacts.DIRTY, 0)
        values.putNull(COLUMN_UPLOAD)
        // The upload just made the provider's label memberships the server's labels.
        values.put(COLUMN_CATEGORIES, CATEGORIES_CERTIFIED)

        addressBook.provider?.update(rawContactSyncURI(), values, null, null)

        this.eTag = eTag
    }

    internal fun labelsKnownOrDeleted(): Boolean =
        addressBook.requireProvider().query(addressBook.rawContactsSyncUri(), arrayOf(RawContacts._ID),
            "${RawContacts._ID}=? AND (${RawContacts.DELETED}!=0 OR $COLUMN_CATEGORIES=?)",
            arrayOf(requireNotNull(id).toString(), CATEGORIES_CERTIFIED), null)?.use { it.moveToFirst() }
            ?: throw ContactsStorageException("Could not check the contact labels")

    /** Keep the raw contact, including its data and memberships, as one pending create.
     * The version guard covers name edits between reading the provider and committing the batch. */
    internal fun detachForRepair(itemUid: String, logical: String = UUID.randomUUID().toString(), copy: String? = null) {
        val provider = addressBook.requireProvider()
        val raw = addressBook.rawContactsSyncUri()
        val row = requireNotNull(id).toString()
        val revision = eTag
        val sameRevision = if (revision == null) "${AndroidContact.COLUMN_ETAG} IS NULL" else "${AndroidContact.COLUMN_ETAG}=?"
        val where = "${RawContacts._ID}=? AND ${AndroidContact.COLUMN_FILENAME}=? AND $sameRevision"
        val identity = arrayOf(row, itemUid)
        val args = if (revision == null) identity else identity + revision
        val (deleted, version) = provider.query(raw, arrayOf(RawContacts.DELETED, RawContacts.VERSION), where, args, null)?.use {
            if (it.moveToFirst()) (it.getInt(0) != 0) to it.getLong(1) else null
        } ?: throw ContactsStorageException("The contact changed during repair")
        if (copy != null && deleted) throw ContactsStorageException("Contact deleted during recovery")
        val ops = arrayListOf<ContentProviderOperation>()
        val detach = if (deleted) ContentProviderOperation.newDelete(raw) else
            ContentProviderOperation.newUpdate(raw)
                .withValue(AndroidContact.COLUMN_FILENAME, copy)
                .withValue(AndroidContact.COLUMN_ETAG, null)
                .withValue(COLUMN_UPLOAD, null)
                .withValue(AndroidContact.COLUMN_UID, logical)
                .withValue(RawContacts.DIRTY, 1)
        ops += detach.withSelection("$where AND ${RawContacts.VERSION}=?", args + version.toString())
            .withExpectedCount(1).build()
        if (!deleted) {
            val data = dataSyncURI()
            val name = "${Data.RAW_CONTACT_ID}=? AND ${Data.MIMETYPE}=?"
            val nameArgs = arrayOf(row, StructuredName.CONTENT_ITEM_TYPE)
            val parts = arrayOf(StructuredName.PREFIX, StructuredName.GIVEN_NAME, StructuredName.MIDDLE_NAME,
                StructuredName.FAMILY_NAME, StructuredName.SUFFIX)
            val rename = provider.query(data, parts + StructuredName.DISPLAY_NAME, name, nameArgs, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    // ContactsProvider splits FN again unless the update includes a non-empty name part.
                    // Preserve every stored part, including names with no given name.
                    val update = ContentProviderOperation.newUpdate(data).withSelection(name, nameArgs).withExpectedCount(1)
                    parts.forEachIndexed { index, column -> update.withValue(column, cursor.getString(index)) }
                    update.withValue(StructuredName.DISPLAY_NAME, cursor.getString(parts.size).orEmpty() + " (conflict copy)")
                } else {
                    ContentProviderOperation.newInsert(data)
                        .withValue(Data.RAW_CONTACT_ID, row)
                        .withValue(Data.MIMETYPE, StructuredName.CONTENT_ITEM_TYPE)
                        .withValue(StructuredName.DISPLAY_NAME, "(conflict copy)")
                }
            } ?: throw ContactsStorageException("Couldn't read the contact name during repair")
            ops += rename.build()
            if (copy != null) {
                // A raw ID now belongs to the copy. Re-list groups so the server
                // original can regain its memberships independently of this row.
                (addressBook as LocalAddressBook).syncState = null
                ops += ContentProviderOperation.newDelete(data).withSelection(name,
                    arrayOf(row, CachedGroupMembership.CONTENT_ITEM_TYPE)).build()
            }
        }
        provider.applyBatch(ops)
    }

    override fun prepareForUpload(fileName: String, uid: String) {
        val values = ContentValues(2)
        values.put(AndroidContact.COLUMN_FILENAME, fileName)
        values.put(AndroidContact.COLUMN_UID, uid)
        addressBook.provider?.update(rawContactSyncURI(), values, null, null)

        contact?.uid = uid
        this.fileName = fileName
    }

    override fun populateData(mimeType: String, row: ContentValues) {
        when (mimeType) {
            CachedGroupMembership.CONTENT_ITEM_TYPE -> cachedGroupMemberships.add(row.getAsLong(CachedGroupMembership.GROUP_ID))
            GroupMembership.CONTENT_ITEM_TYPE -> {
                val groupId = row.getAsLong(GroupMembership.GROUP_ROW_ID)
                val label = categoryGroupTitles()[groupId]
                if (label != null) {
                    // A label group membership is the contact's CATEGORIES value, not a group-vCard membership.
                    contact?.let { if (label !in it.categories) it.categories += label }
                } else
                    groupMemberships.add(groupId)
            }
            UnknownProperties.CONTENT_ITEM_TYPE -> contact?.unknownProperties = row.getAsString(UnknownProperties.UNKNOWN_PROPERTIES)
        }
    }

    override fun add(): Uri {
        val uri = super.add()
        certifyCategories()
        return uri
    }

    override fun update(contact: Contact): Uri {
        val uri = super.update(contact)
        certifyCategories()
        return uri
    }

    /**
     * Replaces only this row's label memberships with [categories], then certifies them. Other rows,
     * group-vCard memberships and the DIRTY flag are untouched; a partial commit stays uncertified.
     */
    fun replaceCategoryProjection(categories: Collection<String>) {
        val book = addressBook as? LocalAddressBook
                ?: throw ContactsStorageException("Label projection needs a SilentSuite address book")
        requireNotNull(id)
        val batch = BatchOperation(book.requireProvider())
        enqueueCategoryReplacement(batch, book, categories)
        batch.commit()
        certifyCategories()
        // A loaded copy no longer matches the provider.
        contact = null
    }

    /** Marks the label memberships complete; called only after the whole write has committed. */
    private fun certifyCategories() {
        val values = ContentValues(1)
        values.put(COLUMN_CATEGORIES, CATEGORIES_CERTIFIED)
        if (addressBook.requireProvider().update(rawContactSyncURI(), values, null, null) != 1)
            throw ContactsStorageException("Couldn't certify the label projection")
    }

    private fun enqueueCategoryReplacement(batch: BatchOperation, book: LocalAddressBook, categories: Collection<String>) {
        val labelGroups = book.categoryGroups().keys
        if (id != null && labelGroups.isNotEmpty())
            batch.enqueue(BatchOperation.CpoBuilder.newDelete(dataSyncURI())
                    .withSelection(
                            "${Data.RAW_CONTACT_ID}=? AND ${Data.MIMETYPE}=? AND " +
                                    "${GroupMembership.GROUP_ROW_ID} IN (${labelGroups.joinToString(",")})",
                            arrayOf(id.toString(), GroupMembership.CONTENT_ITEM_TYPE)
                    )
            )
        for (label in categories.filter { it.isNotBlank() }.distinct())
            batch.enqueue(insertDataBuilder(GroupMembership.RAW_CONTACT_ID)
                    .withValue(GroupMembership.MIMETYPE, GroupMembership.CONTENT_ITEM_TYPE)
                    .withValue(GroupMembership.GROUP_ROW_ID, book.findOrCreateCategoryGroup(label))
            )
        categoryGroupTitles = null
    }

    override fun insertDataRows(batch: BatchOperation) {
        super.insertDataRows(batch)

        (addressBook as? LocalAddressBook)?.let { book ->
            enqueueCategoryReplacement(batch, book, requireNotNull(contact).categories)
        }

        if (id != null) {
            batch.enqueue(BatchOperation.CpoBuilder.newDelete(dataSyncURI())
                    .withSelection(
                            UnknownProperties.RAW_CONTACT_ID + "=? AND " + UnknownProperties.MIMETYPE + "=?",
                            arrayOf(id.toString(), UnknownProperties.CONTENT_ITEM_TYPE)
                    )
            )
        }

        if (contact?.unknownProperties != null) {
            val builder = insertDataBuilder(UnknownProperties.RAW_CONTACT_ID)
                    .withValue(UnknownProperties.MIMETYPE, UnknownProperties.CONTENT_ITEM_TYPE)
                    .withValue(UnknownProperties.UNKNOWN_PROPERTIES, contact?.unknownProperties)
            batch.enqueue(builder)
        }

    }

    fun updateAsDirty(contact: Contact): Uri {
        saveAsDirty = true
        return this.update(contact)
    }

    fun createAsDirty(): Uri {
        // The import UID belongs to the data. Sync reserves the server item separately.
        fileName = null
        saveAsDirty = true
        return this.add()
    }

    override fun buildContact(builder: BatchOperation.CpoBuilder, update: Boolean) {
        super.buildContact(builder, update)
        builder.withValue(ContactsContract.RawContacts.DIRTY, if (saveAsDirty) 1 else 0)
        // Uncertified first: this raw-row operation commits before any membership row can.
        builder.withValue(COLUMN_CATEGORIES, null)
    }


    fun addToGroup(batch: BatchOperation, groupID: Long) {
        batch.enqueue(BatchOperation.CpoBuilder.newInsert(dataSyncURI())
                        .withValue(GroupMembership.MIMETYPE, GroupMembership.CONTENT_ITEM_TYPE)
                        .withValue(GroupMembership.RAW_CONTACT_ID, id)
                        .withValue(GroupMembership.GROUP_ROW_ID, groupID)
        )
        groupMemberships.add(groupID)

        batch.enqueue(BatchOperation.CpoBuilder.newInsert(dataSyncURI())
                        .withValue(CachedGroupMembership.MIMETYPE, CachedGroupMembership.CONTENT_ITEM_TYPE)
                        .withValue(CachedGroupMembership.RAW_CONTACT_ID, id)
                        .withValue(CachedGroupMembership.GROUP_ID, groupID)
        )
        cachedGroupMemberships.add(groupID)
    }

    fun removeGroupMemberships(batch: BatchOperation) {
        batch.enqueue(BatchOperation.CpoBuilder.newDelete(dataSyncURI())
                        .withSelection(
                                Data.RAW_CONTACT_ID + "=? AND " + Data.MIMETYPE + " IN (?,?)",
                                arrayOf(id.toString(), GroupMembership.CONTENT_ITEM_TYPE, CachedGroupMembership.CONTENT_ITEM_TYPE)
                        )
        )
        groupMemberships.clear()
        cachedGroupMemberships.clear()
    }

    /**
     * Returns the IDs of all groups the contact was member of (cached memberships).
     * Cached memberships are kept in sync with memberships by SilentSuite and are used to determine
     * whether a membership has been deleted/added when a raw contact is dirty.
     * @return set of [GroupMembership.GROUP_ROW_ID] (may be empty)
     * @throws ContactsStorageException   on contact provider errors
     * @throws FileNotFoundException      if the current contact can't be found
     */
    fun getCachedGroupMemberships(): Set<Long> {
        contact
        return cachedGroupMemberships
    }

    /**
     * Returns the IDs of all groups the contact is member of.
     * @return set of [GroupMembership.GROUP_ROW_ID]s (may be empty)
     * @throws ContactsStorageException   on contact provider errors
     * @throws FileNotFoundException      if the current contact can't be found
     */
    fun getGroupMemberships(): Set<Long> {
        contact
        return groupMemberships
    }


    // factory

    object Factory: AndroidContactFactory<LocalContact> {
        override fun fromProvider(addressBook: AndroidAddressBook<LocalContact, *>, values: ContentValues) =
                LocalContact(addressBook, values)
    }
}
