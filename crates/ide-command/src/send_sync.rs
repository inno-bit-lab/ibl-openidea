//! Expands `#[derive(SendSync)]`.

use proc_macro2::TokenStream;
use quote::{quote, quote_spanned};
use syn::spanned::Spanned;
use syn::{Data, DeriveInput};

use crate::error;

pub(crate) fn expand(item: DeriveInput) -> syn::Result<TokenStream> {
    let Data::Struct(data) = &item.data else {
        return Err(error(&item.ident, "`SendSync` is derived on structs only"));
    };
    if !item.generics.params.is_empty() {
        return Err(error(&item.generics, "`SendSync` is derived on structs without parameters only"));
    }
    let name = &item.ident;
    let checks = data.fields.iter().map(|f| {
        let ty = &f.ty;
        quote_spanned!(ty.span()=> field::<#ty>();)
    });
    Ok(quote! {
        const _: () = {
            const fn field<T: ::core::marker::Send + ::core::marker::Sync>() {}
            #(#checks)*
        };
        // SAFETY: the constant above compiles only if every field is `Send` and `Sync`.
        unsafe impl ::core::marker::Send for #name {}
        unsafe impl ::core::marker::Sync for #name {}
    })
}
