import {Injectable} from '@angular/core';
import {collection, deleteDoc, doc, Firestore, FirestoreError, getDoc, getDocs, limit, query, setDoc, updateDoc, where} from '@angular/fire/firestore';
import {from, map, Observable, of} from 'rxjs';
import {authorBiosCollectionName} from '../../../secrets';
import {AuthorBio} from '../../../shared/models/author-bio/author-bio';
import {IEEEuser} from '../../../shared/models/ieee-user/ieee-user';
import {NewsItem} from '../../../shared/models/news-item/news-item';

@Injectable({
    providedIn: 'root'
})
export class AuthorBioService {

    collectionName = authorBiosCollectionName;

    constructor(private afs: Firestore) { }

    getBio(uID: string): Observable<AuthorBio | null> {
        if (!uID) return of(null);
        return from(getDoc(doc(this.afs, this.collectionName, uID))).pipe(
            map(snap => snap.exists() ? this.parseBio(snap.data() as AuthorBio) : null)
        );
    }

    // Las noticias nuevas guardan el uID del autor. Las anteriores solo tienen el nombre,
    // así que para ellas se busca la biografía por nombre completo.
    getBioForNews(news: NewsItem): Observable<AuthorBio | null> {
        if (news.authorId) return this.getBio(news.authorId);
        if (!news.author) return of(null);
        const q = query(collection(this.afs, this.collectionName), where('fullname', '==', news.author), limit(1));
        return from(getDocs(q)).pipe(
            map(snaps => snaps.empty ? null : this.parseBio(snaps.docs[0].data() as AuthorBio))
        );
    }

    saveBio(user: IEEEuser, bio: string): Observable<AuthorBio> {
        const data: AuthorBio = {
            uID: user.uID,
            fullname: user.fullname,
            photoURL: user.photoURL ?? null,
            bio: bio.trim()
        };
        return from(setDoc(doc(this.afs, this.collectionName, user.uID), data)).pipe(map(() => data));
    }

    // Mantiene la foto de la biografía al día cuando el usuario actualiza su perfil (lo llama AuthService.updateProfile).
    // Si el usuario no tiene biografía no hay nada que actualizar.
    syncPhoto(uID: string, photoURL: string | null): Promise<void> {
        return updateDoc(doc(this.afs, this.collectionName, uID), {photoURL: photoURL ?? null})
            .catch((err: FirestoreError) => {
                if (err.code !== 'not-found') throw err;
            });
    }

    deleteBio(uID: string): Observable<void> {
        return from(deleteDoc(doc(this.afs, this.collectionName, uID)));
    }

    private parseBio(data: AuthorBio): AuthorBio | null {
        return data && data.bio && data.bio.trim() !== '' ? data : null;
    }
}
