export const AUTHOR_BIO_MAX_LENGTH = 1000;

// Documento público (author-bios/{uID}) que se muestra debajo de las noticias del autor
export interface AuthorBio {
    uID: string;
    fullname: string;
    photoURL: string | null;
    bio: string;
}
